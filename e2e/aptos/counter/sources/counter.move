module counter::counter {
    use std::signer;
    use std::vector;
    use counter::resource_value;

    public entry fun inc(actor: &signer) {
        let records = resource_value::read(signer::address_of(actor));
        let value = if (vector::is_empty(&records)) {
            0
        } else {
            resource_value::get_value(vector::borrow(&records, 0))
        };
        resource_value::save(actor, resource_value::new(value + 1));
    }
}
