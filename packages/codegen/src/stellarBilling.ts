export const stellarBilling = `
pub mod billing {
    use soroban_sdk::{contracttype, symbol_short, token, Address, Env, U256};
    use super::resource_dubhe_billing::Record;

    #[contracttype]
    #[derive(Clone)]
    struct Config {
        sponsor: Address,
        treasury: Address,
        asset: Address,
        base: u64,
        byte: u64,
    }

    pub fn initialize(env: &Env, sponsor: Address, treasury: Address, asset: Address, base: u64, byte: u64) {
        sponsor.require_auth();
        assert!(treasury != env.current_contract_address() && (base != 0 || byte != 0), "Invalid Dubhe billing");
        let key = symbol_short!("billing");
        assert!(!env.storage().instance().has(&key), "Dubhe billing already configured");
        env.storage().instance().set(&key, &Config { sponsor, treasury, asset, base, byte });
    }

    fn config(env: &Env) -> Config {
        env.storage().instance().get(&symbol_short!("billing")).expect("Configure Dubhe billing first")
    }

    fn zero(env: &Env) -> U256 { U256::from_u32(env, 0) }

    fn current(env: &Env, actor: &Address) -> Record {
        Record::load(env).unwrap_or_else(|| Record {
            field_sequence: 0, field_kind: 0, field_actor: actor.clone(),
            field_amount: zero(env), field_bytes: zero(env), field_credit: zero(env),
            field_pending: zero(env), field_settled: zero(env),
        })
    }

    fn record(env: &Env, mut value: Record, actor: &Address, kind: u32, amount: u128, bytes: u64) {
        value.field_sequence += 1;
        value.field_kind = kind;
        value.field_actor = actor.clone();
        value.field_amount = U256::from_u128(env, amount);
        value.field_bytes = U256::from_u128(env, bytes as u128);
        value.save(env);
    }

    pub fn recharge(env: &Env, actor: &Address, amount: i128) {
        let cfg = config(env);
        assert!(actor == &cfg.sponsor && amount > 0, "Invalid sponsor deposit");
        actor.require_auth();
        let mut value = current(env, actor);
        token::Client::new(env, &cfg.asset).transfer(actor, &env.current_contract_address(), &amount);
        value.field_credit = value.field_credit.add(&U256::from_u128(env, amount as u128));
        record(env, value, actor, 1, amount as u128, 0);
    }

    pub(crate) fn charge(env: &Env, actor: &Address, bytes: u64) {
        let cfg = config(env);
        let amount = (cfg.byte as u128) * (bytes as u128) + (cfg.base as u128);
        let mut value = current(env, actor);
        let cost = U256::from_u128(env, amount);
        assert!(value.field_credit >= cost, "Insufficient Dubhe credit");
        value.field_credit = value.field_credit.sub(&cost);
        value.field_pending = value.field_pending.add(&cost);
        record(env, value, actor, 2, amount, bytes);
    }

    pub fn settle(env: &Env, actor: &Address) {
        actor.require_auth();
        let cfg = config(env);
        let mut value = current(env, actor);
        let amount = value.field_pending.to_u128().expect("Dubhe balance too large");
        assert!(amount > 0 && amount <= i128::MAX as u128, "Invalid settlement");
        token::Client::new(env, &cfg.asset).transfer(&env.current_contract_address(), &cfg.treasury, &(amount as i128));
        value.field_settled = value.field_settled.add(&value.field_pending);
        value.field_pending = zero(env);
        record(env, value, actor, 3, amount, 0);
    }

    pub fn refund(env: &Env, actor: &Address, amount: i128) {
        let cfg = config(env);
        assert!(actor == &cfg.sponsor && amount > 0, "Invalid sponsor refund");
        actor.require_auth();
        let mut value = current(env, actor);
        let refund = U256::from_u128(env, amount as u128);
        assert!(value.field_credit >= refund, "Insufficient Dubhe credit");
        value.field_credit = value.field_credit.sub(&refund);
        token::Client::new(env, &cfg.asset).transfer(&env.current_contract_address(), actor, &amount);
        record(env, value, actor, 4, amount as u128, 0);
    }

    pub(crate) fn length_size(mut length: u32) -> u64 {
        let mut size = 1;
        while length >= 128 { length >>= 7; size += 1; }
        size
    }
}
`;
