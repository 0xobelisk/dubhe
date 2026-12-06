use codegen::resource_weapon::{Key, Record};
use near_sdk::{
    env, near,
    serde_json::{self, json, Value},
    AccountId, Gas, NearToken, Promise,
};

pub mod codegen;

#[near(contract_state)]
#[derive(Default)]
pub struct Contract {}

#[near]
impl Contract {
    pub fn dubhe_read(
        &self,
        resource: String,
        owner: AccountId,
        key: Vec<Value>,
    ) -> Option<Value> {
        codegen::read_keyed(&resource, &owner, &key)
    }

    pub fn dubhe_transfer(&mut self, resource: String, key: Vec<Value>, recipient: AccountId) {
        codegen::transfer(&resource, &key, &recipient);
    }

    pub fn mint(&mut self, key: Vec<Value>, record: Value) {
        Record::from_value(&record).insert(&Key::from_values(&key));
    }

    pub fn repair(&mut self, key: Vec<Value>, armor: u32) {
        let key = Key::from_values(&key);
        let mut record =
            Record::load(&env::predecessor_account_id(), &key).expect("Missing source record");
        record.field_stats.field_physical.field_armor = armor;
        record.replace(&key);
    }

    #[private]
    pub fn mint_pair(
        &mut self,
        first_key: Vec<Value>,
        first_record: Value,
        second_key: Vec<Value>,
        second_record: Value,
    ) -> Promise {
        self.mint(first_key, first_record);
        Promise::new(env::current_account_id()).function_call(
            "mint_receipt".to_string(),
            serde_json::to_vec(&json!({ "key": second_key, "record": second_record })).unwrap(),
            NearToken::from_yoctonear(0),
            Gas::from_tgas(25),
        )
    }

    #[private]
    pub fn mint_receipt(&mut self, key: Vec<Value>, record: Value) {
        self.mint(key, record);
    }
}
