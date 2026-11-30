// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {WhisperMailbox} from "../src/WhisperMailbox.sol";

/// Mock of QoreChain's `pqcKeyStatus` precompile (0x…0a02) for Foundry. Every account is registered
/// with possession proven by default, so existing flows pass; a test flips a specific account to
/// exercise the on-chain refusal paths.
contract PqcKeyStatusMock {
    mapping(address => bool) private _unregistered;
    mapping(address => bool) private _unproven;

    function setUnregistered(address account, bool value) external {
        _unregistered[account] = value;
    }

    function setUnproven(address account, bool value) external {
        _unproven[account] = value;
    }

    function pqcKeyStatus(address account)
        external
        view
        returns (bool registered, uint8 algorithmId, bytes memory pubkey, bool possessionProven)
    {
        registered = !_unregistered[account];
        possessionProven = registered && !_unproven[account];
        algorithmId = 3;
        pubkey = registered ? bytes(hex"abcd") : bytes("");
    }
}

contract RejectsQor {
    receive() external payable {
        revert("no");
    }
}

/// Re-enters send() from its receive hook when QOR is attached to it.
contract Reenterer {
    WhisperMailbox public immutable box;
    bytes public envelope;
    uint256 public reentries;

    constructor(WhisperMailbox box_, bytes memory envelope_) {
        box = box_;
        envelope = envelope_;
    }

    receive() external payable {
        if (reentries == 0) {
            reentries++;
            box.send{value: box.messageFee()}(address(this), envelope);
        }
    }
}

/// Standard ERC-20 that returns `true`, like QoreChain's fest tokens (fUSD/fETH/fBTC).
contract MockERC20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(allowance[from][msg.sender] >= amount, "allowance");
        require(balanceOf[from] >= amount, "balance");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// ERC-20 whose `transferFrom` returns no data (like USDT). `sendWithToken` must still accept it.
contract NoReturnERC20 {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address, uint256) external pure returns (bool) {
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external {
        require(balanceOf[from] >= amount, "balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

/// ERC-20 whose `transferFrom` returns `false` without reverting. `sendWithToken` must reject it.
contract FalseReturningERC20 {
    function approve(address, uint256) external pure returns (bool) {
        return true;
    }

    function transferFrom(address, address, uint256) external pure returns (bool) {
        return false;
    }
}

contract WhisperMailboxTest is Test {
    WhisperMailbox internal box;
    address internal feeRecipient = makeAddr("feeRecipient");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    uint256 internal constant FEE = 0.001 ether;
    address internal constant PQC_KEY_STATUS = 0x0000000000000000000000000000000000000a02;
    PqcKeyStatusMock internal pqc;

    event KeyPublished(address indexed account, uint256 indexed version, bytes mlkemPublicKey, bytes card);
    event Linked(address indexed account, address indexed inbox, bytes proof);
    event Message(
        address indexed to, address indexed from, uint256 indexed id, uint256 attached, bytes envelope
    );
    event Request(address indexed to, address indexed from, uint256 indexed id, bytes envelope);
    event TokenAttached(
        address indexed to, address indexed from, uint256 indexed id, address token, uint256 amount
    );

    function setUp() public {
        box = new WhisperMailbox(FEE, feeRecipient);
        // Put the pqcKeyStatus precompile mock at its real address; everyone is registered + proven
        // by default, so the existing flows are unaffected.
        vm.etch(PQC_KEY_STATUS, address(new PqcKeyStatusMock()).code);
        pqc = PqcKeyStatusMock(PQC_KEY_STATUS);
        vm.deal(alice, 100 ether);
        vm.deal(bob, 100 ether);
        vm.deal(carol, 100 ether);
    }

    function _key(uint8 seed) internal pure returns (bytes memory k) {
        k = new bytes(1568);
        k[0] = bytes1(seed);
    }

    function _env(uint256 len) internal pure returns (bytes memory e) {
        e = new bytes(len);
        e[0] = 0x01;
    }

    function _env() internal pure returns (bytes memory) {
        return _env(3400);
    }

    // ------------------------------------------------------------ constructor

    function test_constructor_rejectsZeroFeeRecipient() public {
        vm.expectRevert(WhisperMailbox.InvalidRecipient.selector);
        new WhisperMailbox(FEE, address(0));
    }

    // ------------------------------------------------------------ keys

    function test_publishKey_storesVersionHashAndIndex() public {
        bytes memory k = _key(1);
        vm.expectEmit(true, true, false, true);
        emit KeyPublished(alice, 1, k, "card");
        vm.prank(alice);
        box.publishKey(k, "card");
        assertEq(box.keyVersion(alice), 1);
        assertEq(box.keyHash(alice), keccak256(k));
        uint64[] memory blocks = box.keyBlocks(alice, 0, 10);
        assertEq(blocks.length, 1);
        assertEq(blocks[0], block.number);
    }

    function test_publishKey_rotationBumpsVersionAndAppendsIndexAcrossBlocks() public {
        vm.prank(alice);
        box.publishKey(_key(1), "");
        vm.roll(block.number + 5);
        vm.prank(alice);
        box.publishKey(_key(2), "");
        assertEq(box.keyVersion(alice), 2);
        assertEq(box.keyHash(alice), keccak256(_key(2)));
        assertEq(box.keyBlocks(alice, 0, 10).length, 2);
    }

    function test_publishKey_sameBlockIsIndexedOnce() public {
        vm.startPrank(alice);
        box.publishKey(_key(1), "");
        box.publishKey(_key(2), "");
        vm.stopPrank();
        assertEq(box.keyBlocks(alice, 0, 10).length, 1);
        assertEq(box.keyVersion(alice), 2);
    }

    function test_publishKey_rejectsWrongLength() public {
        vm.startPrank(alice);
        vm.expectRevert(WhisperMailbox.InvalidKeyLength.selector);
        box.publishKey(new bytes(1567), "");
        vm.expectRevert(WhisperMailbox.InvalidKeyLength.selector);
        box.publishKey(new bytes(1569), "");
        vm.expectRevert(WhisperMailbox.InvalidKeyLength.selector);
        box.publishKey("", "");
        vm.stopPrank();
    }

    function test_publishKey_rejectsOversizedCard() public {
        vm.prank(alice);
        vm.expectRevert(WhisperMailbox.ProofTooLarge.selector);
        box.publishKey(_key(1), new bytes(24_577));
    }

    // -------------------------------------------- on-chain PQC key gate (pqcKeyStatus)

    function test_publishKey_acceptedWhenKeyRegisteredAndProven() public {
        // alice is registered + possession-proven in the mock by default.
        vm.prank(alice);
        box.publishKey(_key(1), "card");
        assertEq(box.keyVersion(alice), 1);
    }

    function test_publishKey_refusedWhenNoRegisteredKey() public {
        address mallory = makeAddr("mallory");
        pqc.setUnregistered(mallory, true);
        vm.prank(mallory);
        vm.expectRevert(WhisperMailbox.PqcKeyRequired.selector);
        box.publishKey(_key(1), "card");
    }

    function test_publishKey_refusedWhenPossessionNotProven() public {
        address mallory = makeAddr("mallory");
        pqc.setUnproven(mallory, true);
        vm.prank(mallory);
        vm.expectRevert(WhisperMailbox.PqcKeyRequired.selector);
        box.publishKey(_key(1), "card");
    }

    /// F-6 on chain: an attacker holding only the classical secp256k1 key (no ML-DSA-87 key
    /// registered on QoreChain) cannot publish a substitute inbox key to swap in their own.
    function test_publishKey_f6_classicalOnlyAttackerRefusedOnChain() public {
        address thief = makeAddr("thief");
        pqc.setUnregistered(thief, true); // only a classical key; nothing registered on chain
        vm.prank(thief);
        vm.expectRevert(WhisperMailbox.PqcKeyRequired.selector);
        box.publishKey(_key(9), "forged-card");
    }

    // ------------------------------------------------------------ links

    function test_link_emitsAndIndexesUnderLinkedAccount() public {
        vm.expectEmit(true, true, false, true);
        emit Linked(carol, alice, "proof");
        vm.prank(alice);
        box.link(carol, "proof");
        assertEq(box.linkBlocks(carol, 0, 10).length, 1);
        assertEq(box.linkBlocks(alice, 0, 10).length, 0);
    }

    function test_link_forgedLinkCannotRemoveGenuineOne() public {
        vm.prank(alice);
        box.link(carol, "genuine");
        vm.roll(block.number + 1);
        vm.prank(bob);
        box.link(carol, "forged");
        uint64[] memory blocks = box.linkBlocks(carol, 0, 10);
        assertEq(blocks.length, 2, "both links stay visible for client-side verification");
    }

    function test_link_rejectsZeroAccountAndOversizedProof() public {
        vm.startPrank(alice);
        vm.expectRevert(WhisperMailbox.InvalidRecipient.selector);
        box.link(address(0), "");
        vm.expectRevert(WhisperMailbox.ProofTooLarge.selector);
        box.link(carol, new bytes(24_577));
        vm.stopPrank();
    }

    function test_link_refusedWhenInboxHasNoRegisteredKey() public {
        address mallory = makeAddr("mallory");
        pqc.setUnregistered(mallory, true);
        vm.prank(mallory);
        vm.expectRevert(WhisperMailbox.PqcKeyRequired.selector);
        box.link(carol, "proof");
    }

    function test_link_refusedWhenInboxPossessionNotProven() public {
        address mallory = makeAddr("mallory");
        pqc.setUnproven(mallory, true);
        vm.prank(mallory);
        vm.expectRevert(WhisperMailbox.PqcKeyRequired.selector);
        box.link(carol, "proof");
    }

    // ------------------------------------------------------------ send

    function test_send_emitsIndexesAndCollectsFee() public {
        bytes memory e = _env();
        vm.expectEmit(true, true, true, true);
        emit Message(bob, alice, 0, 0, e);
        vm.prank(alice);
        box.send{value: FEE}(bob, e);
        assertEq(box.messageCount(), 1);
        assertEq(box.collectedFees(), FEE);
        assertEq(address(box).balance, FEE);
        assertEq(box.inboxBlocks(bob, 0, 10).length, 1);
        assertEq(box.outboxBlocks(alice, 0, 10).length, 1);
        assertEq(box.inboxBlocks(alice, 0, 10).length, 0);
    }

    function test_send_forwardsAttachedQor() public {
        uint256 before = bob.balance;
        vm.expectEmit(true, true, true, true);
        emit Message(bob, alice, 0, 0.5 ether, _env());
        vm.prank(alice);
        box.send{value: FEE + 0.5 ether}(bob, _env());
        assertEq(bob.balance, before + 0.5 ether);
        assertEq(box.collectedFees(), FEE);
        assertEq(address(box).balance, FEE);
    }

    function test_send_requiresFee() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(WhisperMailbox.FeeRequired.selector, FEE));
        box.send{value: FEE - 1}(bob, _env());
    }

    function test_send_rejectsBadEnvelopeSizes() public {
        vm.startPrank(alice);
        vm.expectRevert(WhisperMailbox.InvalidEnvelope.selector);
        box.send{value: FEE}(bob, _env(1687));
        vm.expectRevert(WhisperMailbox.InvalidEnvelope.selector);
        box.send{value: FEE}(bob, _env(24_577));
        box.send{value: FEE}(bob, _env(1688));
        box.send{value: FEE}(bob, _env(24_576));
        vm.stopPrank();
        assertEq(box.messageCount(), 2);
    }

    function test_send_rejectsZeroRecipient() public {
        vm.prank(alice);
        vm.expectRevert(WhisperMailbox.InvalidRecipient.selector);
        box.send{value: FEE}(address(0), _env());
    }

    function test_send_noteToSelfAllowed() public {
        vm.prank(alice);
        box.send{value: FEE}(alice, _env());
        assertEq(box.inboxBlocks(alice, 0, 10).length, 1);
        assertEq(box.outboxBlocks(alice, 0, 10).length, 1);
    }

    function test_send_indexAppendsPerBlockOnly() public {
        vm.startPrank(alice);
        box.send{value: FEE}(bob, _env());
        box.send{value: FEE}(bob, _env());
        vm.roll(block.number + 1);
        box.send{value: FEE}(bob, _env());
        vm.stopPrank();
        uint64[] memory blocks = box.inboxBlocks(bob, 0, 10);
        assertEq(blocks.length, 2);
        assertEq(blocks[1], blocks[0] + 1);
        assertEq(box.messageCount(), 3);
    }

    function test_send_revertsWhenRecipientRejectsAttachedQor() public {
        RejectsQor r = new RejectsQor();
        vm.prank(alice);
        vm.expectRevert(WhisperMailbox.TransferFailed.selector);
        box.send{value: FEE + 1}(address(r), _env());
        // without attachment the same recipient can still be messaged
        vm.prank(alice);
        box.send{value: FEE}(address(r), _env());
        assertEq(box.messageCount(), 1);
    }

    function test_send_reentrancyKeepsAccountingConsistent() public {
        Reenterer r = new Reenterer(box, _env());
        vm.deal(address(r), 1 ether);
        vm.prank(alice);
        box.send{value: FEE + 0.1 ether}(address(r), _env());
        assertEq(r.reentries(), 1);
        assertEq(box.messageCount(), 2);
        assertEq(box.collectedFees(), 2 * FEE);
        assertEq(address(box).balance, 2 * FEE, "contract holds exactly the collected fees");
    }

    // ------------------------------------------------------------ token attachments (fUSD/fETH/fBTC)

    function _token() internal returns (MockERC20 t) {
        t = new MockERC20();
        t.mint(alice, 1_000_000);
        vm.prank(alice);
        t.approve(address(box), type(uint256).max);
    }

    function test_sendWithToken_movesTokenFromSenderToRecipientAndKeepsFee() public {
        MockERC20 t = _token();
        bytes memory e = _env();

        vm.expectEmit(true, true, true, true);
        emit Message(bob, alice, 0, 0, e);
        vm.expectEmit(true, true, true, true);
        emit TokenAttached(bob, alice, 0, address(t), 1000);

        vm.prank(alice);
        box.sendWithToken{value: FEE}(bob, e, address(t), 1000);

        assertEq(t.balanceOf(bob), 1000, "recipient received the token");
        assertEq(t.balanceOf(alice), 1_000_000 - 1000, "sender debited");
        assertEq(t.balanceOf(address(box)), 0, "mailbox takes no custody");
        assertEq(box.collectedFees(), FEE);
        assertEq(address(box).balance, FEE);
        assertEq(box.messageCount(), 1);
        assertEq(box.inboxBlocks(bob, 0, 10).length, 1);
        assertEq(box.outboxBlocks(alice, 0, 10).length, 1);
    }

    function test_sendWithToken_acceptsTokenThatReturnsNoData() public {
        NoReturnERC20 t = new NoReturnERC20();
        t.mint(alice, 1000);
        vm.prank(alice);
        box.sendWithToken{value: FEE}(bob, _env(), address(t), 400);
        assertEq(t.balanceOf(bob), 400);
    }

    function test_sendWithToken_rejectsTokenThatReturnsFalse() public {
        FalseReturningERC20 t = new FalseReturningERC20();
        vm.prank(alice);
        vm.expectRevert(WhisperMailbox.TokenTransferFailed.selector);
        box.sendWithToken{value: FEE}(bob, _env(), address(t), 1);
    }

    function test_sendWithToken_refusedWithoutAllowance() public {
        MockERC20 t = new MockERC20();
        t.mint(alice, 1000); // minted but never approved
        vm.prank(alice);
        vm.expectRevert(WhisperMailbox.TokenTransferFailed.selector);
        box.sendWithToken{value: FEE}(bob, _env(), address(t), 500);
        assertEq(box.messageCount(), 0, "a failed token transfer sends no message");
    }

    function test_sendWithToken_refusedWithoutBalance() public {
        MockERC20 t = new MockERC20();
        vm.prank(alice);
        t.approve(address(box), type(uint256).max); // approved but holds nothing
        vm.prank(alice);
        vm.expectRevert(WhisperMailbox.TokenTransferFailed.selector);
        box.sendWithToken{value: FEE}(bob, _env(), address(t), 1);
    }

    function test_sendWithToken_rejectsZeroTokenOrAmount() public {
        MockERC20 t = _token();
        vm.startPrank(alice);
        vm.expectRevert(WhisperMailbox.InvalidAttachment.selector);
        box.sendWithToken{value: FEE}(bob, _env(), address(0), 1000);
        vm.expectRevert(WhisperMailbox.InvalidAttachment.selector);
        box.sendWithToken{value: FEE}(bob, _env(), address(t), 0);
        vm.stopPrank();
    }

    function test_sendWithToken_rejectsStrayNativeValue() public {
        MockERC20 t = _token();
        // The token is the attachment; this path carries the fee and nothing more.
        vm.prank(alice);
        vm.expectRevert(WhisperMailbox.InvalidAttachment.selector);
        box.sendWithToken{value: FEE + 1}(bob, _env(), address(t), 1000);
    }

    function test_sendWithToken_requiresFee() public {
        MockERC20 t = _token();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(WhisperMailbox.FeeRequired.selector, FEE));
        box.sendWithToken{value: FEE - 1}(bob, _env(), address(t), 1000);
    }

    function test_sendWithToken_rejectsBadEnvelope() public {
        MockERC20 t = _token();
        vm.prank(alice);
        vm.expectRevert(WhisperMailbox.InvalidEnvelope.selector);
        box.sendWithToken{value: FEE}(bob, _env(1687), address(t), 1000);
    }

    function test_sendWithToken_honoursRequestMode() public {
        MockERC20 t = _token();
        vm.prank(bob);
        box.setRequestMode(true);
        vm.prank(alice);
        vm.expectRevert(WhisperMailbox.RequestOnly.selector);
        box.sendWithToken{value: FEE}(bob, _env(), address(t), 1000);
        assertEq(t.balanceOf(bob), 0, "no token moves when the send is refused");
    }

    function test_sendWithToken_honoursBlock() public {
        MockERC20 t = _token();
        vm.prank(bob);
        box.setBlocked(alice, true);
        vm.prank(alice);
        vm.expectRevert(WhisperMailbox.SenderBlocked.selector);
        box.sendWithToken{value: FEE}(bob, _env(), address(t), 1000);
    }

    function test_sendWithToken_feeWithdrawableTokenIsNot() public {
        MockERC20 t = _token();
        vm.prank(alice);
        box.sendWithToken{value: FEE}(bob, _env(), address(t), 1000);
        vm.prank(feeRecipient);
        box.withdrawFees();
        assertEq(feeRecipient.balance, FEE);
        assertEq(t.balanceOf(feeRecipient), 0, "the fee recipient cannot take attached tokens");
    }

    function testFuzz_sendWithToken_arbitraryAmountArrives(uint128 amount) public {
        vm.assume(amount > 0);
        MockERC20 t = new MockERC20();
        t.mint(alice, amount);
        vm.prank(alice);
        t.approve(address(box), amount);
        vm.prank(alice);
        box.sendWithToken{value: FEE}(bob, _env(), address(t), amount);
        assertEq(t.balanceOf(bob), amount);
        assertEq(t.balanceOf(alice), 0);
    }

    // ------------------------------------------------------------ request mode, allow and block

    function test_requestMode_blocksUnknownSenders() public {
        vm.prank(bob);
        box.setRequestMode(true);
        vm.prank(alice);
        vm.expectRevert(WhisperMailbox.RequestOnly.selector);
        box.send{value: FEE}(bob, _env());
        assertFalse(box.canMessage(alice, bob));
    }

    function test_requestMode_requestThenAllowThenSend() public {
        vm.prank(bob);
        box.setRequestMode(true);

        vm.expectEmit(true, true, true, true);
        emit Request(bob, alice, 0, _env());
        vm.prank(alice);
        box.request{value: FEE}(bob, _env());
        assertEq(box.inboxBlocks(bob, 0, 10).length, 1);

        vm.prank(bob);
        box.setAllowed(alice, true);
        assertTrue(box.canMessage(alice, bob));
        vm.prank(alice);
        box.send{value: FEE}(bob, _env());
        assertEq(box.messageCount(), 2);

        vm.prank(bob);
        box.setAllowed(alice, false);
        vm.prank(alice);
        vm.expectRevert(WhisperMailbox.RequestOnly.selector);
        box.send{value: FEE}(bob, _env());
    }

    function test_requestMode_selfMessageStillAllowed() public {
        vm.startPrank(bob);
        box.setRequestMode(true);
        box.send{value: FEE}(bob, _env());
        vm.stopPrank();
        assertTrue(box.canMessage(bob, bob));
    }

    function test_request_rejectsAttachedQor() public {
        vm.prank(alice);
        vm.expectRevert(WhisperMailbox.NoAttachmentOnRequest.selector);
        box.request{value: FEE + 1}(bob, _env());
    }

    function test_request_requiresFeeAndValidEnvelope() public {
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(WhisperMailbox.FeeRequired.selector, FEE));
        box.request{value: 0}(bob, _env());
        vm.expectRevert(WhisperMailbox.InvalidEnvelope.selector);
        box.request{value: FEE}(bob, _env(10));
        vm.stopPrank();
    }

    function test_blocked_refusesSendAndRequest() public {
        vm.prank(bob);
        box.setBlocked(alice, true);
        vm.startPrank(alice);
        vm.expectRevert(WhisperMailbox.SenderBlocked.selector);
        box.send{value: FEE}(bob, _env());
        vm.expectRevert(WhisperMailbox.SenderBlocked.selector);
        box.request{value: FEE}(bob, _env());
        vm.stopPrank();
        assertFalse(box.canMessage(alice, bob));
        // other senders unaffected
        vm.prank(carol);
        box.send{value: FEE}(bob, _env());
    }

    function test_blocked_winsOverAllowed() public {
        vm.startPrank(bob);
        box.setRequestMode(true);
        box.setAllowed(alice, true);
        box.setBlocked(alice, true);
        vm.stopPrank();
        assertFalse(box.canMessage(alice, bob));
        vm.prank(alice);
        vm.expectRevert(WhisperMailbox.SenderBlocked.selector);
        box.send{value: FEE}(bob, _env());
    }

    function test_canMessage_zeroRecipientIsFalse() public view {
        assertFalse(box.canMessage(alice, address(0)));
    }

    // ------------------------------------------------------------ fees

    function test_withdrawFees_onlyRecipientAndResets() public {
        vm.prank(alice);
        box.send{value: FEE}(bob, _env());
        vm.prank(alice);
        vm.expectRevert(WhisperMailbox.NotFeeRecipient.selector);
        box.withdrawFees();

        uint256 before = feeRecipient.balance;
        vm.prank(feeRecipient);
        box.withdrawFees();
        assertEq(feeRecipient.balance, before + FEE);
        assertEq(box.collectedFees(), 0);
        assertEq(address(box).balance, 0);

        vm.prank(feeRecipient);
        box.withdrawFees(); // nothing left: still succeeds, moves 0
        assertEq(feeRecipient.balance, before + FEE);
    }

    function test_withdrawFees_cannotTakeAttachedQor() public {
        RejectsQor r = new RejectsQor();
        vm.prank(alice);
        box.send{value: FEE}(address(r), _env());
        vm.prank(alice);
        box.send{value: FEE + 1 ether}(bob, _env());
        vm.prank(feeRecipient);
        box.withdrawFees();
        assertEq(feeRecipient.balance, 2 * FEE);
    }

    // ------------------------------------------------------------ index pagination

    function test_indexes_paginate() public {
        vm.startPrank(alice);
        for (uint256 i = 0; i < 5; i++) {
            vm.roll(block.number + 1);
            box.send{value: FEE}(bob, _env());
        }
        vm.stopPrank();
        assertEq(box.inboxBlocks(bob, 0, 2).length, 2);
        assertEq(box.inboxBlocks(bob, 4, 10).length, 1);
        assertEq(box.inboxBlocks(bob, 5, 10).length, 0);
        assertEq(box.inboxBlocks(bob, 99, 10).length, 0);
        assertEq(box.inboxBlocks(bob, 1, type(uint256).max).length, 4, "huge limit does not overflow");
        (uint256 inbox, uint256 outbox, uint256 keys, uint256 links) = box.indexLengths(bob);
        assertEq(inbox, 5);
        assertEq(outbox, 0);
        assertEq(keys, 0);
        assertEq(links, 0);
    }

    // ------------------------------------------------------------ fuzz

    function testFuzz_send_attachedArrivesAndFeeKept(uint96 extra) public {
        uint256 value = FEE + uint256(extra) % 50 ether;
        uint256 before = bob.balance;
        vm.deal(alice, value);
        vm.prank(alice);
        box.send{value: value}(bob, _env());
        assertEq(bob.balance, before + (value - FEE));
        assertEq(address(box).balance, FEE);
    }

    function testFuzz_send_envelopeBounds(uint16 len) public {
        bytes memory e = new bytes(len);
        vm.prank(alice);
        if (len < 1688 || len > 24_576) {
            vm.expectRevert(WhisperMailbox.InvalidEnvelope.selector);
            box.send{value: FEE}(bob, e);
        } else {
            box.send{value: FEE}(bob, e);
            assertEq(box.messageCount(), 1);
        }
    }
}
