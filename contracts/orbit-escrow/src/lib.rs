#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, Bytes,
    BytesN, Env, String,
};

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    Open,
    Released,
    Reclaimed,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Escrow {
    pub id: u64,
    pub client: Address,
    pub agent: Address,
    pub token: Address,
    pub amount: i128,
    pub deliverable_hash: BytesN<32>,
    pub deadline: u64,
    pub title: String,
    pub status: Status,
    pub created_at: u64,
    pub settled_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Stats {
    pub total_created: u64,
    /// Outstanding principal, in stroops. Decreases on either settlement path.
    pub total_locked_stroops: i128,
    pub total_released_stroops: i128,
    pub total_reclaimed_stroops: i128,
}

#[contracttype]
enum Key {
    Token,
    Stats,
    Escrow(u64),
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum OrbitError {
    InvalidAmount = 1,
    InvalidDeadline = 2,
    SelfEscrow = 3,
    NotFound = 4,
    AlreadySettled = 5,
    DeadlineExpired = 6,
    DeadlineNotReached = 7,
    HashMismatch = 8,
    UnsupportedToken = 9,
    Overflow = 10,
    InvalidParty = 11,
}

#[contract]
pub struct OrbitEscrow;

// Roughly 90 days at five seconds per ledger. Rent is paid on writes only.
// Cap at the network limit. Longer-lived entries can be restored after archival.
const TARGET_TTL: u32 = 90 * 17_280;

fn save(env: &Env, escrow: &Escrow, stats: &Stats) {
    let ttl = TARGET_TTL.min(env.storage().max_ttl());
    let key = Key::Escrow(escrow.id);
    let records = env.storage().persistent();
    records.set(&key, escrow);
    records.extend_ttl(&key, ttl / 2, ttl);
    let instance = env.storage().instance();
    instance.set(&Key::Stats, stats);
    instance.extend_ttl(ttl / 2, ttl);
}

fn load(env: &Env, id: u64) -> Result<Escrow, OrbitError> {
    env.storage()
        .persistent()
        .get(&Key::Escrow(id))
        .ok_or(OrbitError::NotFound)
}

fn open(env: &Env, id: u64) -> Result<Escrow, OrbitError> {
    let escrow = load(env, id)?;
    if escrow.status != Status::Open {
        return Err(OrbitError::AlreadySettled);
    }
    Ok(escrow)
}

fn stats(env: &Env) -> Stats {
    env.storage()
        .instance()
        .get(&Key::Stats)
        .unwrap_or_default()
}

// Only the stored beneficiary can be paid. A failed SAC transfer rolls the
// entire invocation back, including the record and accounting updates.
fn settle(env: &Env, mut escrow: Escrow, status: Status) -> Result<(), OrbitError> {
    let mut totals = stats(env);
    let (recipient, counter) = match status {
        Status::Released => (&escrow.agent, &mut totals.total_released_stroops),
        Status::Reclaimed => (&escrow.client, &mut totals.total_reclaimed_stroops),
        Status::Open => unreachable!(),
    };
    *counter = counter
        .checked_add(escrow.amount)
        .ok_or(OrbitError::Overflow)?;
    totals.total_locked_stroops = totals
        .total_locked_stroops
        .checked_sub(escrow.amount)
        .filter(|amount| *amount >= 0)
        .ok_or(OrbitError::Overflow)?;
    escrow.status = status;
    escrow.settled_at = env.ledger().timestamp();
    save(env, &escrow, &totals);
    token::Client::new(env, &escrow.token).transfer(
        &env.current_contract_address(),
        recipient,
        &escrow.amount,
    );
    Ok(())
}

#[contractimpl]
impl OrbitEscrow {
    /// Bind one SAC at deployment. There is no token setter or admin key.
    /// This prevents untrusted token callbacks or mixing assets in XLM totals.
    pub fn __constructor(env: Env, token: Address) {
        env.storage().instance().set(&Key::Token, &token);
    }

    pub fn get_token(env: Env) -> Address {
        env.storage().instance().get(&Key::Token).unwrap()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_escrow(
        env: Env,
        client: Address,
        agent: Address,
        token: Address,
        amount: i128,
        deliverable_hash: BytesN<32>,
        deadline: u64,
        title: String,
    ) -> Result<u64, OrbitError> {
        client.require_auth();
        let now = env.ledger().timestamp();
        if amount <= 0 {
            return Err(OrbitError::InvalidAmount);
        }
        if deadline <= now {
            return Err(OrbitError::InvalidDeadline);
        }
        if client == agent {
            return Err(OrbitError::SelfEscrow);
        }
        let vault = env.current_contract_address();
        if agent == vault || client == vault || agent == token || client == token {
            return Err(OrbitError::InvalidParty);
        }
        if token != Self::get_token(env.clone()) {
            return Err(OrbitError::UnsupportedToken);
        }

        let mut totals = stats(&env);
        let id = totals
            .total_created
            .checked_add(1)
            .ok_or(OrbitError::Overflow)?;
        totals.total_created = id;
        totals.total_locked_stroops = totals
            .total_locked_stroops
            .checked_add(amount)
            .ok_or(OrbitError::Overflow)?;

        token::Client::new(&env, &token).transfer(&client, &vault, &amount);
        let escrow = Escrow {
            id,
            client,
            agent,
            token,
            amount,
            deliverable_hash,
            deadline,
            title,
            status: Status::Open,
            created_at: now,
            settled_at: 0,
        };
        save(&env, &escrow, &totals);
        env.events().publish(
            (symbol_short!("orbit"), symbol_short!("created")),
            (
                id,
                escrow.client,
                escrow.agent,
                amount,
                escrow.deliverable_hash,
                deadline,
            ),
        );
        Ok(id)
    }

    /// The exact deadline belongs to the agent. The client can reclaim only
    /// from a later ledger. The payload becomes public on successful release.
    pub fn verify_and_release(
        env: Env,
        escrow_id: u64,
        deliverable_payload: Bytes,
    ) -> Result<BytesN<32>, OrbitError> {
        let escrow = open(&env, escrow_id)?;
        escrow.agent.require_auth();
        if env.ledger().timestamp() > escrow.deadline {
            return Err(OrbitError::DeadlineExpired);
        }
        let computed: BytesN<32> = env.crypto().sha256(&deliverable_payload).into();
        if computed != escrow.deliverable_hash {
            return Err(OrbitError::HashMismatch);
        }

        let data = (
            escrow_id,
            escrow.agent.clone(),
            escrow.amount,
            computed.clone(),
        );
        settle(&env, escrow, Status::Released)?;
        env.events()
            .publish((symbol_short!("orbit"), symbol_short!("released")), data);
        Ok(computed)
    }

    pub fn reclaim_expired(env: Env, escrow_id: u64) -> Result<i128, OrbitError> {
        let escrow = open(&env, escrow_id)?;
        escrow.client.require_auth();
        if env.ledger().timestamp() <= escrow.deadline {
            return Err(OrbitError::DeadlineNotReached);
        }
        let amount = escrow.amount;
        let data = (escrow_id, escrow.client.clone(), amount);
        settle(&env, escrow, Status::Reclaimed)?;
        env.events()
            .publish((symbol_short!("orbit"), symbol_short!("reclaimed")), data);
        Ok(amount)
    }

    pub fn get_escrow(env: Env, escrow_id: u64) -> Result<Escrow, OrbitError> {
        load(&env, escrow_id)
    }

    pub fn get_stats(env: Env) -> Stats {
        stats(&env)
    }

    pub fn verify_hash_preview(env: Env, deliverable_payload: Bytes) -> BytesN<32> {
        env.crypto().sha256(&deliverable_payload).into()
    }
}

#[cfg(test)]
mod test;
