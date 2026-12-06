// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {DubheStorage} from "./codegen/DubheStorage.sol";

contract Counter is DubheStorage {
    function setValue(uint64 value) external {
        _set_value(value);
    }
}
