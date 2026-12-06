// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {Counter} from "../src/Counter.sol";

contract CounterUser {
    function increment(Counter counter) external {
        counter.inc();
    }
}

contract CounterTest {
    function testCountersAreScopedByCaller() external {
        Counter counter = new Counter();
        CounterUser alice = new CounterUser();
        CounterUser bob = new CounterUser();

        require(!counter.get_value(address(alice)).present, "unexpected initial value");
        alice.increment(counter);
        bob.increment(counter);
        alice.increment(counter);

        require(counter.get_value(address(alice)).field_value == 2, "wrong Alice counter");
        require(counter.get_value(address(bob)).field_value == 1, "wrong Bob counter");
        require(!counter.get_value(address(this)).present, "wrong caller was updated");
    }
}
