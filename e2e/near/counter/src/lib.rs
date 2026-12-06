use codegen::resource_value::Record;
use near_sdk::{
    env, near,
    serde_json::{self, Value},
    AccountId, Gas, NearToken, Promise,
};

pub mod codegen;

#[near(contract_state)]
#[derive(Default)]
pub struct Contract {}

fn increment(owner: &AccountId) {
    let value = Record::load(owner).map_or(0, |record| record.field_value);
    Record {
        field_value: value.checked_add(1).expect("Counter overflow"),
    }
    .save(owner);
}

#[near]
impl Contract {
    pub fn dubhe_read(&self, resource: String, owner: Option<AccountId>) -> Option<Value> {
        codegen::read(&resource, owner.as_ref())
    }

    pub fn inc(&mut self) {
        increment(&env::predecessor_account_id());
    }

    pub fn inc_twice(&mut self) -> Promise {
        let owner = env::predecessor_account_id();
        increment(&owner);
        Promise::new(env::current_account_id()).function_call(
            "inc_receipt".to_string(),
            serde_json::to_vec(&serde_json::json!({ "owner": owner })).unwrap(),
            NearToken::from_yoctonear(0),
            Gas::from_tgas(20),
        )
    }

    #[private]
    pub fn inc_receipt(&mut self, owner: AccountId) {
        increment(&owner);
    }
}
