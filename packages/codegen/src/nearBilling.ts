export const nearBilling = `
pub mod billing {
    use near_sdk::{borsh::{self, BorshDeserialize, BorshSerialize}, env,
        serde_json::json, AccountId, Gas, NearToken, Promise, PromiseResult};
    use super::resource_dubhe_billing::Record;

    const CONFIG: &[u8] = b"dubhe:billing:config";
    const FLIGHT: &[u8] = b"dubhe:billing:settlement";

    #[derive(BorshDeserialize, BorshSerialize)]
    #[borsh(crate = "near_sdk::borsh")]
    struct Config { sponsor: AccountId, treasury: AccountId, base: u128, byte: u128 }

    #[derive(BorshDeserialize, BorshSerialize)]
    #[borsh(crate = "near_sdk::borsh")]
    struct Settlement { id: u64, amount: u128, actor: AccountId }

    pub fn configure(sponsor: AccountId, treasury: AccountId, base: u128, byte: u128) {
        assert_eq!(env::predecessor_account_id(), env::current_account_id(), "Only the contract account can configure billing");
        assert_ne!(treasury, env::current_account_id(), "Invalid Dubhe treasury");
        assert!(base > 0 || byte > 0, "Invalid Dubhe rates");
        assert!(!env::storage_has_key(CONFIG), "Dubhe billing already configured");
        env::storage_write(CONFIG, &borsh::to_vec(&Config { sponsor, treasury, base, byte }).unwrap());
    }

    fn config() -> Config {
        borsh::from_slice(&env::storage_read(CONFIG).expect("Configure Dubhe billing first")).unwrap()
    }

    fn integer(value: &[u8; 32]) -> u128 { u128::from_le_bytes(value[..16].try_into().unwrap()) }

    fn bytes(value: u128) -> [u8; 32] {
        let mut result = [0; 32];
        result[..16].copy_from_slice(&value.to_le_bytes());
        result
    }

    fn current(actor: &AccountId) -> Record {
        Record::load().unwrap_or_else(|| Record {
            field_sequence: 0, field_kind: 0, field_actor: actor.clone(),
            field_amount: [0; 32], field_bytes: [0; 32], field_credit: [0; 32],
            field_pending: [0; 32], field_settled: [0; 32],
        })
    }

    fn record(value: &mut Record, actor: AccountId, kind: u8, amount: u128, size: u128) {
        value.field_sequence = value.field_sequence.checked_add(1).unwrap();
        value.field_kind = kind;
        value.field_actor = actor;
        value.field_amount = bytes(amount);
        value.field_bytes = bytes(size);
        value.save();
    }

    pub fn recharge() {
        let actor = env::predecessor_account_id();
        let amount = env::attached_deposit().as_yoctonear();
        assert!(actor == config().sponsor && amount > 0, "Invalid sponsor recharge");
        let mut value = current(&actor);
        value.field_credit = bytes(integer(&value.field_credit).checked_add(amount).unwrap());
        record(&mut value, actor, 1, amount, 0);
    }

    pub(crate) fn charge(actor: &AccountId, size: usize) {
        let cfg = config();
        let size = size as u128;
        let amount = cfg.byte.checked_mul(size).and_then(|n| n.checked_add(cfg.base)).unwrap();
        let mut value = current(actor);
        let credit = integer(&value.field_credit).checked_sub(amount).expect("Insufficient Dubhe credit");
        value.field_credit = bytes(credit);
        value.field_pending = bytes(integer(&value.field_pending).checked_add(amount).unwrap());
        record(&mut value, actor.clone(), 2, amount, size);
    }

    pub fn settle() -> Promise {
        assert!(!env::storage_has_key(FLIGHT), "Dubhe settlement already pending");
        let actor = env::predecessor_account_id();
        let mut value = current(&actor);
        let amount = integer(&value.field_pending);
        assert!(amount > 0, "No accrued Dubhe fees");
        record(&mut value, actor.clone(), 5, amount, 0);
        let id = value.field_sequence;
        env::storage_write(FLIGHT, &borsh::to_vec(&Settlement { id, amount, actor }).unwrap());
        Promise::new(config().treasury).transfer(NearToken::from_yoctonear(amount)).then(
            Promise::new(env::current_account_id()).function_call(
                "dubhe_settle_callback".into(), json!({ "id": id }).to_string().into_bytes(),
                NearToken::from_yoctonear(0), Gas::from_tgas(25)
            )
        )
    }

    pub fn on_settlement(id: u64) -> bool {
        assert_eq!(env::predecessor_account_id(), env::current_account_id(), "Private Dubhe callback");
        let transfer: Settlement = borsh::from_slice(&env::storage_read(FLIGHT).expect("Missing Dubhe settlement")).unwrap();
        assert_eq!(transfer.id, id, "Stale Dubhe settlement");
        let mut value = current(&transfer.actor);
        let success = matches!(env::promise_result(0), PromiseResult::Successful(_));
        let kind = if success {
            value.field_pending = bytes(integer(&value.field_pending).checked_sub(transfer.amount).unwrap());
            value.field_settled = bytes(integer(&value.field_settled).checked_add(transfer.amount).unwrap());
            3
        } else { 6 };
        env::storage_remove(FLIGHT);
        record(&mut value, transfer.actor, kind, transfer.amount, 0);
        success
    }

    pub(crate) fn length_size(mut size: usize) -> usize {
        let mut bytes = 1;
        while size >= 128 { size >>= 7; bytes += 1; }
        bytes
    }
}
`;
