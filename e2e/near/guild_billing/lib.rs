use near_sdk::{json_types::U128, near, serde_json::Value, AccountId, Promise};

pub mod codegen;
use codegen::{billing, resource_notice, resource_weapon::{Key, Record}};

#[near(contract_state)]
#[derive(Default)]
pub struct Contract {}

#[near]
impl Contract {
    pub fn dubhe_read(&self, resource: String, owner: Option<AccountId>, key: Option<Vec<Value>>) -> Option<Value> {
        match key {
            Some(key) => codegen::read_keyed(&resource, owner.as_ref().expect("Missing owner"), &key),
            None => codegen::read(&resource, owner.as_ref()),
        }
    }
    #[private]
    pub fn configure_billing(&mut self, sponsor: AccountId, treasury: AccountId, base: U128, byte: U128) {
        billing::configure(sponsor, treasury, base.0, byte.0);
    }
    #[payable]
    pub fn recharge(&mut self) { billing::recharge(); }
    pub fn settle(&mut self) -> Promise { billing::settle() }
    #[private]
    pub fn dubhe_settle_callback(&mut self, id: u64) -> bool { billing::on_settlement(id) }
    pub fn mint(&mut self, key: Vec<Value>, record: Value) {
        Record::from_value(&record).insert(&Key::from_values(&key));
    }
    pub fn repair(&mut self, key: Vec<Value>, armor: u32) {
        Record::set_field_stats_field_physical_field_armor(&Key::from_values(&key), armor);
    }
    pub fn discard(&mut self, key: Vec<Value>) { Record::discard(&Key::from_values(&key)); }
    pub fn dubhe_transfer(&mut self, resource: String, key: Vec<Value>, recipient: AccountId) {
        codegen::transfer(&resource, &key, &recipient);
    }
    pub fn notice(&mut self, value: u32) {
        resource_notice::Record { field_value: value }.save();
    }
}
