extern crate std;

use super::*;
use soroban_sdk::testutils::{storage::Persistent as _, Address as _, Events as _, Ledger};
use soroban_sdk::{IntoVal, Val, Vec};

const NOW: u64 = 1_700_000_000;
const END: u64 = NOW + 60;
const INITIAL: i128 = 1_000_000_000;
const FIFTY: i128 = 500_000_000;
const FIFTEEN: i128 = 150_000_000;

struct Fixture {
    env: Env,
    id: Address,
    client: Address,
    agent: Address,
    token: Address,
    payload: Bytes,
    digest: BytesN<32>,
    title: String,
}

impl Fixture {
    fn new() -> Self {
        let env = Env::default();
        env.ledger().set_timestamp(NOW);
        env.mock_all_auths();
        let client = Address::generate(&env);
        let agent = Address::generate(&env);
        let token = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        token::StellarAssetClient::new(&env, &token).mint(&client, &INITIAL);
        let id = env.register(OrbitEscrow, (token.clone(),));
        let payload = Bytes::from_slice(&env, br#"{"status":"complete"}"#);
        let digest = env.crypto().sha256(&payload).into();
        let title = String::from_str(&env, "Milestone 1");
        Self {
            env,
            id,
            client,
            agent,
            token,
            payload,
            digest,
            title,
        }
    }

    fn contract(&self) -> OrbitEscrowClient<'_> {
        OrbitEscrowClient::new(&self.env, &self.id)
    }

    fn create(&self, amount: i128) -> u64 {
        self.contract().create_escrow(
            &self.client,
            &self.agent,
            &self.token,
            &amount,
            &self.digest,
            &END,
            &self.title,
        )
    }

    fn reject_create(
        &self,
        agent: &Address,
        token: &Address,
        amount: i128,
        deadline: u64,
        error: OrbitError,
    ) {
        let result = self.contract().try_create_escrow(
            &self.client,
            agent,
            token,
            &amount,
            &self.digest,
            &deadline,
            &self.title,
        );
        assert_eq!(result, Err(Ok(error)));
        assert_eq!(self.contract().get_stats(), Stats::default());
        assert_eq!(self.balances(), (INITIAL, 0, 0));
    }

    fn balances(&self) -> (i128, i128, i128) {
        let sac = token::Client::new(&self.env, &self.token);
        (
            sac.balance(&self.client),
            sac.balance(&self.id),
            sac.balance(&self.agent),
        )
    }

    fn assert_event(&self, name: soroban_sdk::Symbol) {
        let (source, topics, _) = self.env.events().all().last().unwrap();
        let expected: Vec<Val> = (symbol_short!("orbit"), name).into_val(&self.env);
        assert_eq!(source, self.id);
        assert_eq!(topics, expected);
    }
}

#[test]
fn lock_stores_commitment_and_bumps_persistent_ttl() {
    let f = Fixture::new();
    assert_eq!(f.contract().get_token(), f.token);
    assert_eq!(f.create(FIFTY), 1);
    f.assert_event(symbol_short!("created"));
    assert_eq!(f.env.auths()[0].0, f.client);
    assert_eq!(f.balances(), (INITIAL - FIFTY, FIFTY, 0));
    let e = f.contract().get_escrow(&1);
    assert_eq!(
        e,
        Escrow {
            id: 1,
            client: f.client.clone(),
            agent: f.agent.clone(),
            token: f.token.clone(),
            amount: FIFTY,
            deliverable_hash: f.digest.clone(),
            deadline: END,
            title: f.title.clone(),
            status: Status::Open,
            created_at: NOW,
            settled_at: 0,
        }
    );
    f.env.as_contract(&f.id, || {
        assert_eq!(
            f.env.storage().persistent().get_ttl(&Key::Escrow(1)),
            TARGET_TTL
        );
    });
}

#[test]
fn correct_preimage_pays_only_the_agent() {
    let f = Fixture::new();
    let id = f.create(FIFTY);
    f.env.ledger().set_timestamp(NOW + 1);
    assert_eq!(f.contract().verify_and_release(&id, &f.payload), f.digest);
    f.assert_event(symbol_short!("released"));
    assert_eq!(f.env.auths()[0].0, f.agent);
    assert_eq!(f.balances(), (INITIAL - FIFTY, 0, FIFTY));
    let e = f.contract().get_escrow(&id);
    assert_eq!(e.status, Status::Released);
    assert_eq!(e.settled_at, NOW + 1);
}

#[test]
fn hash_mismatch_preserves_every_balance_and_the_open_record() {
    let f = Fixture::new();
    let id = f.create(FIFTY);
    let before = f.contract().get_escrow(&id);
    let stats = f.contract().get_stats();
    let mut changed = f.payload.clone();
    changed.push_back(b' ');
    assert_eq!(
        f.contract().try_verify_and_release(&id, &changed),
        Err(Ok(OrbitError::HashMismatch))
    );
    assert_eq!(f.balances(), (INITIAL - FIFTY, FIFTY, 0));
    assert_eq!(f.contract().get_escrow(&id), before);
    assert_eq!(f.contract().get_stats(), stats);
    assert_eq!(f.contract().verify_and_release(&id, &f.payload), f.digest);
}

#[test]
fn released_escrow_rejects_both_replays() {
    let f = Fixture::new();
    let id = f.create(FIFTY);
    f.contract().verify_and_release(&id, &f.payload);
    assert_eq!(
        f.contract().try_verify_and_release(&id, &f.payload),
        Err(Ok(OrbitError::AlreadySettled))
    );
    f.env.ledger().set_timestamp(END + 1);
    assert_eq!(
        f.contract().try_reclaim_expired(&id),
        Err(Ok(OrbitError::AlreadySettled))
    );
    assert_eq!(f.balances(), (INITIAL - FIFTY, 0, FIFTY));
}

#[test]
fn early_reclaim_cannot_move_funds() {
    let f = Fixture::new();
    let id = f.create(FIFTEEN);
    assert_eq!(
        f.contract().try_reclaim_expired(&id),
        Err(Ok(OrbitError::DeadlineNotReached))
    );
    assert_eq!(f.balances(), (INITIAL - FIFTEEN, FIFTEEN, 0));
}

#[test]
fn exact_deadline_is_exclusively_the_agents() {
    let f = Fixture::new();
    let id = f.create(FIFTY);
    f.env.ledger().set_timestamp(END);
    assert_eq!(
        f.contract().try_reclaim_expired(&id),
        Err(Ok(OrbitError::DeadlineNotReached))
    );
    assert_eq!(f.contract().verify_and_release(&id, &f.payload), f.digest);
}

#[test]
fn expired_release_fails_even_with_correct_payload() {
    let f = Fixture::new();
    let id = f.create(FIFTY);
    f.env.ledger().set_timestamp(END + 1);
    assert_eq!(
        f.contract().try_verify_and_release(&id, &f.payload),
        Err(Ok(OrbitError::DeadlineExpired))
    );
    assert_eq!(f.contract().get_escrow(&id).status, Status::Open);
    assert_eq!(f.balances(), (INITIAL - FIFTY, FIFTY, 0));
}

#[test]
fn expired_reclaim_refunds_once() {
    let f = Fixture::new();
    let id = f.create(FIFTEEN);
    f.env.ledger().set_timestamp(END + 1);
    assert_eq!(f.contract().reclaim_expired(&id), FIFTEEN);
    f.assert_event(symbol_short!("reclaimed"));
    assert_eq!(f.env.auths()[0].0, f.client);
    assert_eq!(f.balances(), (INITIAL, 0, 0));
    let e = f.contract().get_escrow(&id);
    assert_eq!(e.status, Status::Reclaimed);
    assert_eq!(e.settled_at, END + 1);
    assert_eq!(
        f.contract().try_reclaim_expired(&id),
        Err(Ok(OrbitError::AlreadySettled))
    );
    assert_eq!(
        f.contract().try_verify_and_release(&id, &f.payload),
        Err(Ok(OrbitError::AlreadySettled))
    );
}

#[test]
fn amount_must_be_positive() {
    let f = Fixture::new();
    for amount in [0, -1, i128::MIN] {
        f.reject_create(&f.agent, &f.token, amount, END, OrbitError::InvalidAmount);
    }
}

#[test]
fn self_escrow_is_invalid() {
    let f = Fixture::new();
    f.reject_create(&f.client, &f.token, FIFTY, END, OrbitError::SelfEscrow);
}

#[test]
fn vault_and_sac_cannot_be_the_payee() {
    let f = Fixture::new();
    for address in [&f.id, &f.token] {
        f.reject_create(address, &f.token, FIFTY, END, OrbitError::InvalidParty);
    }
}

#[test]
fn token_substitution_cannot_inflate_xlm_stats() {
    let f = Fixture::new();
    f.reject_create(
        &f.agent,
        &Address::generate(&f.env),
        FIFTY,
        END,
        OrbitError::UnsupportedToken,
    );
}

#[test]
fn deadline_must_be_strictly_in_the_future() {
    let f = Fixture::new();
    for deadline in [NOW - 1, NOW] {
        f.reject_create(
            &f.agent,
            &f.token,
            FIFTY,
            deadline,
            OrbitError::InvalidDeadline,
        );
    }
}

#[test]
fn unknown_id_is_not_an_open_escrow() {
    let f = Fixture::new();
    assert_eq!(
        f.contract().try_get_escrow(&0),
        Err(Ok(OrbitError::NotFound))
    );
    assert_eq!(
        f.contract().try_reclaim_expired(&999),
        Err(Ok(OrbitError::NotFound))
    );
    assert_eq!(
        f.contract().try_verify_and_release(&1, &f.payload),
        Err(Ok(OrbitError::NotFound))
    );
}

#[test]
fn aggregate_outstanding_balance_matches_sac_across_two_paths() {
    let f = Fixture::new();
    let c = f.contract();
    assert_eq!(c.get_stats(), Stats::default());
    let one = f.create(FIFTY);
    let two = f.create(FIFTEEN);
    assert_eq!((one, two), (1, 2));
    assert_eq!(c.get_stats().total_locked_stroops, FIFTY + FIFTEEN);
    c.verify_and_release(&one, &f.payload);
    assert_eq!(c.get_stats().total_locked_stroops, FIFTEEN);
    assert_eq!(f.balances().1, FIFTEEN);
    f.env.ledger().set_timestamp(END + 1);
    c.reclaim_expired(&two);
    assert_eq!(
        c.get_stats(),
        Stats {
            total_created: 2,
            total_locked_stroops: 0,
            total_released_stroops: FIFTY,
            total_reclaimed_stroops: FIFTEEN,
        }
    );
    assert_eq!(f.balances(), (INITIAL - FIFTY, 0, FIFTY));
}

#[test]
fn preview_is_sha256_of_exact_bytes_without_writes() {
    let f = Fixture::new();
    let bytes = Bytes::from_slice(&f.env, b"abc");
    let expected = BytesN::from_array(
        &f.env,
        &[
            0xba, 0x78, 0x16, 0xbf, 0x8f, 0x01, 0xcf, 0xea, 0x41, 0x41, 0x40, 0xde, 0x5d, 0xae,
            0x22, 0x23, 0xb0, 0x03, 0x61, 0xa3, 0x96, 0x17, 0x7a, 0x9c, 0xb4, 0x10, 0xff, 0x61,
            0xf2, 0x00, 0x15, 0xad,
        ],
    );
    assert_eq!(f.contract().verify_hash_preview(&bytes), expected);
    assert_eq!(f.contract().get_stats(), Stats::default());
}

#[test]
fn insufficient_balance_does_not_consume_an_id() {
    let f = Fixture::new();
    assert!(f
        .contract()
        .try_create_escrow(
            &f.client,
            &f.agent,
            &f.token,
            &(INITIAL + 1),
            &f.digest,
            &END,
            &f.title
        )
        .is_err());
    assert_eq!(f.contract().get_stats(), Stats::default());
    assert_eq!(f.balances(), (INITIAL, 0, 0));
    assert_eq!(f.create(FIFTEEN), 1);
}

#[test]
fn signatures_are_required_even_with_a_valid_preimage_or_after_expiry() {
    let f = Fixture::new();
    let id = f.create(FIFTY);
    let c = f.contract();
    f.env.set_auths(&[]);
    assert!(c
        .try_create_escrow(&f.client, &f.agent, &f.token, &FIFTEEN, &f.digest, &END, &f.title)
        .is_err());
    assert!(c.try_verify_and_release(&id, &f.payload).is_err());
    f.env.ledger().set_timestamp(END + 1);
    assert!(c.try_reclaim_expired(&id).is_err());
    assert_eq!(c.get_escrow(&id).status, Status::Open);
    assert_eq!(f.balances(), (INITIAL - FIFTY, FIFTY, 0));
}

#[test]
fn failed_outbound_transfers_roll_back_record_and_accounting() {
    let f = Fixture::new();
    let id = f.create(FIFTY);
    let c = f.contract();
    let before = c.get_escrow(&id);
    let totals = c.get_stats();

    // Fault injection in the test host only. Force the SAC to reject the
    // outgoing transfer after the contract has staged its settlement writes.
    f.env.as_contract(&f.id, || {
        let sac = token::Client::new(&f.env, &f.token);
        sac.transfer(&f.id, &f.client, &FIFTY);
    });
    assert_eq!(f.balances(), (INITIAL, 0, 0));
    assert!(c.try_verify_and_release(&id, &f.payload).is_err());
    assert_eq!(c.get_escrow(&id), before);
    assert_eq!(c.get_stats(), totals);

    f.env.ledger().set_timestamp(END + 1);
    assert!(c.try_reclaim_expired(&id).is_err());
    assert_eq!(c.get_escrow(&id), before);
    assert_eq!(c.get_stats(), totals);
    assert_eq!(f.balances(), (INITIAL, 0, 0));
}

#[test]
fn exhausted_id_counter_never_wraps_or_takes_a_deposit() {
    let f = Fixture::new();
    let totals = Stats {
        total_created: u64::MAX,
        ..Stats::default()
    };
    f.env.as_contract(&f.id, || {
        f.env.storage().instance().set(&Key::Stats, &totals);
    });
    let c = f.contract();
    assert_eq!(
        c.try_create_escrow(&f.client, &f.agent, &f.token, &FIFTY, &f.digest, &END, &f.title),
        Err(Ok(OrbitError::Overflow))
    );
    assert_eq!(c.get_stats(), totals);
    assert_eq!(c.try_get_escrow(&0), Err(Ok(OrbitError::NotFound)));
    assert_eq!(f.balances(), (INITIAL, 0, 0));
}
