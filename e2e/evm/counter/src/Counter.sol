// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {DubheStorage} from "./codegen/DubheStorage.sol";

contract Counter is DubheStorage {
    function inc() external {
        _set_value(get_value(msg.sender).field_value + 1);
    }
}
