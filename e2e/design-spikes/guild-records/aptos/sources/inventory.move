module guild_storage_spike::inventory {
    use std::signer;
    use std::string::{Self, String};
    use std::vector;
    use aptos_std::table::{Self, Table};
    use aptos_framework::event;

    const E_MISSING: u64 = 1;
    const E_COLLISION: u64 = 2;
    const E_METADATA: u64 = 3;
    const E_SAME_OWNER: u64 = 4;

    struct Key has copy, drop, store { owner: address, season_id: u32, item_id: u64 }
    struct Physical has copy, drop, store { armor: u32, pierce: u32 }
    struct Stats has copy, drop, store { physical: Physical, power: u64 }
    struct Weapon has copy, drop, store {
        durability: u32, rarity: u8, name: String, affixes: vector<u32>, stats: Stats
    }
    struct Inventory has key { weapons: Table<Key, Weapon> }

    #[event]
    struct RecordSet has drop, store { key: Key, value: Weapon }
    #[event]
    struct RecordDelete has drop, store { key: Key }

    fun init_module(publisher: &signer) {
        move_to(publisher, Inventory { weapons: table::new<Key, Weapon>() });
    }

    fun key(owner: address, season_id: u32, item_id: u64): Key {
        Key { owner, season_id, item_id }
    }

    fun insert(actor: &signer, season: u32, item: u64, value: Weapon) acquires Inventory {
        let bytes = string::bytes(&value.name);
        assert!(vector::length(bytes) > 0 && vector::length(bytes) <= 64
            && vector::length(&value.affixes) <= 8, E_METADATA);
        let i = 0;
        while (i < vector::length(bytes)) {
            assert!(*vector::borrow(bytes, i) < 128, E_METADATA);
            i = i + 1;
        };
        let id = key(signer::address_of(actor), season, item);
        let weapons = &mut borrow_global_mut<Inventory>(@guild_storage_spike).weapons;
        assert!(!table::contains(weapons, id), E_COLLISION);
        table::add(weapons, id, value);
        event::emit(RecordSet { key: id, value });
    }

    fun tune(actor: &signer, season: u32, item: u64, armor: u32) acquires Inventory {
        let id = key(signer::address_of(actor), season, item);
        let weapons = &mut borrow_global_mut<Inventory>(@guild_storage_spike).weapons;
        assert!(table::contains(weapons, id), E_MISSING);
        let weapon = table::borrow_mut(weapons, id);
        weapon.stats.physical.armor = armor;
        event::emit(RecordSet { key: id, value: *weapon });
    }

    fun transfer(actor: &signer, recipient: address, season: u32, item: u64) acquires Inventory {
        let sender = signer::address_of(actor);
        assert!(recipient != sender, E_SAME_OWNER);
        let source = key(sender, season, item);
        let target = key(recipient, season, item);
        let weapons = &mut borrow_global_mut<Inventory>(@guild_storage_spike).weapons;
        assert!(table::contains(weapons, source), E_MISSING);
        assert!(!table::contains(weapons, target), E_COLLISION);
        let value = table::remove(weapons, source);
        table::add(weapons, target, value);
        event::emit(RecordDelete { key: source });
        event::emit(RecordSet { key: target, value });
    }

    #[test_only]
    fun blade(): Weapon {
        Weapon {
            durability: 29, rarity: 4, name: string::utf8(b"Dawnblade"),
            affixes: vector[91, 7, 91],
            stats: Stats { physical: Physical { armor: 16, pierce: 23 }, power: 9007199254740997 }
        }
    }

    #[test(publisher = @guild_storage_spike, alice = @0xa11ce)]
    fun preserves_fields_and_moves_to_recipient_without_recipient_signer(publisher: signer, alice: signer)
        acquires Inventory {
        init_module(&publisher);
        let item = 9007199254740993;
        insert(&alice, 7, item, blade());
        insert(&alice, 8, item, blade());
        tune(&alice, 7, item, 90);
        transfer(&alice, @0xb0b, 7, item);
        let weapons = &borrow_global<Inventory>(@guild_storage_spike).weapons;
        assert!(!table::contains(weapons, key(@0xa11ce, 7, item)), 10);
        let original = blade();
        let moved = table::borrow(weapons, key(@0xb0b, 7, item));
        assert!(*table::borrow(weapons, key(@0xa11ce, 8, item)) == original, 11);
        assert!(moved.stats.physical.armor == 90 && moved.stats.physical.pierce == 23
            && moved.stats.power == original.stats.power && moved.name == original.name
            && moved.affixes == original.affixes && moved.rarity == original.rarity
            && moved.durability == original.durability, 12);
        assert!(vector::length(&event::emitted_events<RecordSet>()) == 4, 13);
        assert!(vector::length(&event::emitted_events<RecordDelete>()) == 1, 14);
        assert!(event::was_event_emitted(&RecordDelete { key: key(@0xa11ce, 7, item) }), 15);
        assert!(event::was_event_emitted(&RecordSet { key: key(@0xb0b, 7, item), value: *moved }), 16);
    }

    #[test(publisher = @guild_storage_spike, alice = @0xa11ce, bob = @0xb0b)]
    #[expected_failure(abort_code = E_COLLISION, location = Self)]
    fun rejects_occupied_target(publisher: signer, alice: signer, bob: signer) acquires Inventory {
        init_module(&publisher);
        insert(&alice, 7, 1, blade());
        insert(&bob, 7, 1, blade());
        transfer(&alice, @0xb0b, 7, 1);
    }

    #[test(publisher = @guild_storage_spike, alice = @0xa11ce, bob = @0xb0b)]
    #[expected_failure(abort_code = E_MISSING, location = Self)]
    fun rejects_other_owners_record(publisher: signer, alice: signer, bob: signer) acquires Inventory {
        init_module(&publisher);
        insert(&alice, 7, 1, blade());
        transfer(&bob, @0xc01, 7, 1);
    }

    #[test(publisher = @guild_storage_spike, alice = @0xa11ce)]
    #[expected_failure(abort_code = E_METADATA, location = Self)]
    fun rejects_overlong_affix_list(publisher: signer, alice: signer) acquires Inventory {
        init_module(&publisher);
        let weapon = blade();
        weapon.affixes = vector[1, 2, 3, 4, 5, 6, 7, 8, 9];
        insert(&alice, 7, 1, weapon);
    }
}
