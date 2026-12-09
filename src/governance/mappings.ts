import { Address, BigInt, Bytes, dataSource, ethereum, log } from "@graphprotocol/graph-ts";
import {
  Governance,
  GovernanceTimelock,
  Proposal,
  StakingToken,
  TimelockOperation,
  TimelockOperationByTx,
  Token,
} from "../../generated/schema";
import {
  CallScheduled,
  Cancelled,
  MinDelayChange,
  RoleGranted,
  RoleRevoked,
  Timelock,
} from "../../generated/templates/Governance/Timelock";
import {
  _handleProposalCanceled,
  _handleProposalCreated,
  _handleProposalExecuted,
  _handleProposalExtended,
  _handleOptimisticProposalCreated,
  _handleProposalQueued,
  _handleVoteCast,
  getGovernance,
  getProposal,
  setOptimisticProposalVetoThresholdVotes,
} from "../governance/handlers";
import { removeFromArrayAtIndex } from "../utils/arrays";
import {
  BIGINT_ONE,
  BIGINT_ZERO,
  ProposalState,
  Role,
} from "../utils/constants";
import {
  Governor,
  LateQuorumVoteExtensionSet,
  ProposalCanceled,
  ProposalCreated,
  ProposalExecuted,
  ProposalExtended,
  ProposalQueued,
  ProposalThresholdSet,
  OptimisticParamsUpdated,
  OptimisticProposalCreated,
  ProposalThrottleUpdated,
  QuorumNumeratorUpdated,
  VoteCast,
  VotingDelaySet,
  VotingPeriodSet,
  Upgraded,
} from "./../../generated/templates/Governance/Governor";
import {
  attachGovernanceToTimelock,
  refreshProposalThreshold,
} from "../utils/getters";

// ProposalCanceled(proposalId)
export function handleProposalCanceled(event: ProposalCanceled): void {
  _handleProposalCanceled(event.params.proposalId.toString(), event);
}

// ProposalCreated(proposalId, proposer, targets, values, signatures, calldatas, startBlock, endBlock, description)
export function handleProposalCreated(event: ProposalCreated): void {
  const quorumVotes = getQuorumFromContract(
    event.address,
    event.block.timestamp.minus(BIGINT_ONE)
  );

  refreshProposalThreshold(getGovernance(event.address.toHexString()));

  // FIXME: Prefer to use a single object arg for params
  // e.g.  { proposalId: event.params.proposalId, proposer: event.params.proposer, ...}
  // but graph wasm compilation breaks for unknown reasons
  _handleProposalCreated(
    event.params.proposalId,
    event.params.proposer.toHexString(),
    event.params.targets,
    event.params.values,
    event.params.signatures,
    event.params.calldatas,
    event.params.voteStart,
    event.params.voteEnd,
    event.params.description,
    quorumVotes,
    event
  );
}

export function handleOptimisticProposalCreated(
  event: OptimisticProposalCreated
): void {
  _handleOptimisticProposalCreated(
    event.params.proposalId,
    event.params.vetoThreshold,
    event
  );
}

// ProposalExecuted(proposalId)
export function handleProposalExecuted(event: ProposalExecuted): void {
  _handleProposalExecuted(event.params.proposalId.toString(), event);
}

// ProposalExtended(proposalId, extendedDeadline)
export function handleProposalExtended(event: ProposalExtended): void {
  _handleProposalExtended(
    event.params.proposalId.toString(),
    event.params.extendedDeadline
  );
}

// ProposalQueued(proposalId, eta)
export function handleProposalQueued(event: ProposalQueued): void {
  _handleProposalQueued(
    event.params.proposalId,
    event.params.etaSeconds,
    event
  );
}

export function handleTimelockMinDelayChange(event: MinDelayChange): void {
  const timelock = GovernanceTimelock.load(event.address.toHexString())!;
  timelock.executionDelay = event.params.newDuration;
  timelock.save();
}

export function handleTimelockCallScheduled(event: CallScheduled): void {
  // Store the timelock operation with its transaction hash
  // This will be used to link the timelock ID to the proposal
  const timelockId = event.params.id.toHexString();
  const txHash = event.transaction.hash.toHexString();

  const operation = new TimelockOperation(timelockId);
  operation.transactionHash = txHash;
  operation.blockNumber = event.block.number;
  operation.timestamp = event.block.timestamp;
  operation.save();

  // Create a mapping from transaction hash to timelock ID
  // This allows ProposalQueued handler to retrieve the timelock ID
  const operationByTx = new TimelockOperationByTx(txHash);
  operationByTx.timelockId = timelockId;
  operationByTx.save();
}

export function handleTimelockCancelled(event: Cancelled): void {
  const timelockId = event.params.id.toHexString();

  // Load the timelock operation to get the associated proposal
  const operation = TimelockOperation.load(timelockId);
  if (!operation) {
    log.error("TimelockOperation not found for timelockId: {}", [timelockId]);
    return;
  }

  if (!operation.proposal) {
    log.error(
      "TimelockOperation has no associated proposal for timelockId: {}",
      [timelockId]
    );
    return;
  }

  // Load and update the proposal
  const proposal = Proposal.load(operation.proposal as string);
  if (!proposal) {
    log.error("Proposal not found for id: {}", [operation.proposal as string]);
    return;
  }

  proposal.state = ProposalState.CANCELED;
  proposal.cancellationTxnHash = event.transaction.hash.toHexString();
  proposal.cancellationBlock = event.block.number;
  proposal.cancellationTime = event.block.timestamp;
  proposal.save();

  // Update governance proposal state counts
  const governance = getGovernance(proposal.governance);
  governance.proposalsCanceled = governance.proposalsCanceled.plus(BIGINT_ONE);
  governance.save();
}

export function handleProposalThresholdSet(event: ProposalThresholdSet): void {
  const governance = getGovernance(event.address.toHexString());
  governance.proposalThreshold = event.params.newProposalThreshold;
  governance.proposalThresholdExact = true;
  governance.save();
}

// UUPS upgrades (e.g. vlRSR to 1.1.0) change version(); it is otherwise read only when the governance is created.
export function handleGovernorUpgraded(event: Upgraded): void {
  refreshGovernanceVersion(event.address);
}

// Polls a governor upgraded before the graft this release starts from, so its Upgraded event is never replayed.
export function handleGovernanceVersionRefresh(block: ethereum.Block): void {
  refreshGovernanceVersion(dataSource.address());
}

function refreshGovernanceVersion(governor: Address): void {
  const governance = Governance.load(governor.toHexString());
  if (!governance) return;
  const version = Governor.bind(governor).try_version();
  if (version.reverted) {
    log.warning("version() reverted on governor {}", [governor.toHexString()]);
    return;
  }
  governance.version = version.value;
  governance.save();
}

export function handleLateQuorumVoteExtensionSet(
  event: LateQuorumVoteExtensionSet
): void {
  const governance = getGovernance(event.address.toHexString());
  governance.lateQuorumVoteExtension = event.params.newVoteExtension;
  governance.save();
}

// QuorumNumeratorUpdated(oldQuorumNumerator, newQuorumNumerator)
export function handleQuorumNumeratorUpdated(
  event: QuorumNumeratorUpdated
): void {
  const governance = getGovernance(event.address.toHexString());
  governance.quorumNumerator = event.params.newQuorumNumerator;
  governance.save();
}

export function handleOptimisticParamsUpdated(
  event: OptimisticParamsUpdated
): void {
  const governance = getGovernance(event.address.toHexString());
  governance.isOptimistic = true;
  governance.optimisticVetoDelay = event.params.optimisticParams.vetoDelay;
  governance.optimisticVetoPeriod = event.params.optimisticParams.vetoPeriod;
  governance.optimisticVetoThreshold =
    event.params.optimisticParams.vetoThreshold;
  governance.save();
}

export function handleProposalThrottleUpdated(
  event: ProposalThrottleUpdated
): void {
  const governance = getGovernance(event.address.toHexString());
  governance.isOptimistic = true;
  governance.optimisticProposalThrottleCapacity = event.params.throttleCapacity;
  governance.save();
}

function getLatestProposalValues(proposalId: string): Proposal {
  const proposal = getProposal(proposalId);

  if (!proposal.totalDelegateVotes.equals(BIGINT_ZERO)) return proposal;

  const governance = getGovernance(proposal.governance);
  const stakingToken = StakingToken.load(governance.token)!;
  const token = Token.load(stakingToken.token)!;

  if (proposal.state == ProposalState.PENDING) {
    proposal.state = ProposalState.ACTIVE;
  }

  proposal.tokenHoldersAtStart = token.currentHolderCount;

  if (proposal.isOptimistic) {
    proposal.delegatesAtStart = stakingToken.currentOptimisticDelegates;
    setOptimisticProposalVetoThresholdVotes(
      proposal,
      governance,
      Governor.bind(Address.fromString(proposal.governance)),
      BigInt.fromString(proposal.id),
      null
    );
  } else {
    proposal.delegatesAtStart = stakingToken.currentDelegates;
    proposal.quorumVotes = getQuorumFromContract(
      Address.fromString(proposal.governance),
      proposal.voteStart
    );
  }

  return proposal;
}

// VoteCast(account, proposalId, support, weight, reason);
export function handleVoteCast(event: VoteCast): void {
  const proposal = getLatestProposalValues(event.params.proposalId.toString());

  _handleVoteCast(
    proposal,
    event.params.voter.toHexString(),
    event.params.weight,
    event.params.reason,
    event.params.support,
    event
  );
}

export function handleVotingDelaySet(event: VotingDelaySet): void {
  const governance = getGovernance(event.address.toHexString());
  governance.votingDelay = event.params.newVotingDelay;
  governance.save();
}

export function handleVotingPeriodSet(event: VotingPeriodSet): void {
  const governance = getGovernance(event.address.toHexString());
  governance.votingPeriod = event.params.newVotingPeriod;
  governance.save();
}

export function handleTimelockRoleGranted(event: RoleGranted): void {
  let timelock = GovernanceTimelock.load(event.address.toHexString())!;
  let timelockContract = Timelock.bind(event.address);
  let guardianRole = timelockContract.CANCELLER_ROLE();
  let proposerRole = timelockContract.PROPOSER_ROLE();
  let optimisticProposerRole = Bytes.fromHexString(Role.OPTIMISTIC_PROPOSER);
  let account = event.params.account.toHexString();

  if (event.params.role.equals(guardianRole)) {
    timelock.guardians = addUniqueString(timelock.guardians, account);
    timelock.save();
  } else if (event.params.role.equals(optimisticProposerRole)) {
    timelock.optimisticProposers = addUniqueString(
      getNullableStringArray(timelock.optimisticProposers),
      account
    );
    timelock.save();

    if (timelock.governance !== null) {
      const governance = getGovernance(timelock.governance!);
      governance.optimisticProposers = getNullableStringArray(
        timelock.optimisticProposers
      );
      governance.save();
    }
  } else if (event.params.role.equals(proposerRole)) {
    // Track Governor
    attachGovernanceToTimelock(timelock, event.params.account);
  }
}

export function handleTimelockRoleRevoked(event: RoleRevoked): void {
  let timelock = GovernanceTimelock.load(event.address.toHexString())!;

  let timelockContract = Timelock.bind(event.address);
  let guardianRole = timelockContract.CANCELLER_ROLE();
  let optimisticProposerRole = Bytes.fromHexString(Role.OPTIMISTIC_PROPOSER);
  let account = event.params.account.toHexString();

  if (event.params.role.equals(guardianRole)) {
    let current = timelock.guardians;
    let index = current.indexOf(account);

    if (index != -1) {
      timelock.guardians = removeFromArrayAtIndex(current, index);
    }

    timelock.save();
  } else if (event.params.role.equals(optimisticProposerRole)) {
    let optimisticProposers = getNullableStringArray(
      timelock.optimisticProposers
    );
    let index = optimisticProposers.indexOf(account);

    if (index != -1) {
      timelock.optimisticProposers = removeFromArrayAtIndex(
        optimisticProposers,
        index
      );
      timelock.save();

      if (timelock.governance !== null) {
        const governance = getGovernance(timelock.governance!);
        governance.optimisticProposers = getNullableStringArray(
          timelock.optimisticProposers
        );
        governance.save();
      }
    }
  }
}

function getNullableStringArray(value: Array<string> | null): Array<string> {
  return value !== null ? value : new Array<string>();
}

function addUniqueString(value: Array<string>, item: string): Array<string> {
  if (value.indexOf(item) == -1) {
    value.push(item);
  }
  return value;
}

function getQuorumFromContract(
  contractAddress: Address,
  blockTimestamp: BigInt
): BigInt {
  const governance = getGovernance(contractAddress.toHexString());
  const contract = Governor.bind(contractAddress);
  const quorumVotes = contract.quorum(blockTimestamp);

  governance.quorumVotes = quorumVotes;
  governance.save();

  return quorumVotes;
}
