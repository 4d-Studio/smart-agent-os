from __future__ import annotations

from enum import Enum


class RunState(str, Enum):
    CREATED = "created"
    EXECUTING = "executing"
    CHECKING = "checking"
    JUDGING = "judging"
    RETRYABLE_FAIL = "retryable_fail"
    SUCCESS = "success"
    ESCALATED = "escalated"
    TERMINAL_FAIL = "terminal_fail"
    INFRA_ERROR = "infra_error"
    OUTCOME_UNKNOWN = "outcome_unknown"
    ABORTED = "aborted"


class Event(str, Enum):
    PREFLIGHT_OK = "preflight_ok"
    PREFLIGHT_FAIL = "preflight_fail"
    SUBMITTED = "submitted"
    CHECKS_PASS = "checks_pass"
    CHECKS_FAIL = "checks_fail"
    JUDGE_PASS = "judge_pass"
    JUDGE_FAIL = "judge_fail"
    JUDGE_ERROR = "judge_error"
    RETRY = "retry"
    CAP_REACHED = "cap_reached"
    COMPLETE = "complete"
    DISAGREE = "disagree"
    SESSION_LOST = "session_lost"
    ABORT = "abort"


_TRANSITIONS = {
    (RunState.CREATED, Event.PREFLIGHT_OK): RunState.EXECUTING,
    (RunState.CREATED, Event.PREFLIGHT_FAIL): RunState.TERMINAL_FAIL,
    (RunState.EXECUTING, Event.SUBMITTED): RunState.CHECKING,
    (RunState.CHECKING, Event.CHECKS_PASS): RunState.JUDGING,
    (RunState.CHECKING, Event.CHECKS_FAIL): RunState.RETRYABLE_FAIL,
    (RunState.CHECKING, Event.COMPLETE): RunState.SUCCESS,
    (RunState.JUDGING, Event.JUDGE_PASS): RunState.SUCCESS,
    (RunState.JUDGING, Event.JUDGE_FAIL): RunState.RETRYABLE_FAIL,
    (RunState.JUDGING, Event.JUDGE_ERROR): RunState.INFRA_ERROR,
    (RunState.RETRYABLE_FAIL, Event.RETRY): RunState.EXECUTING,
    (RunState.RETRYABLE_FAIL, Event.CAP_REACHED): RunState.ESCALATED,
    (RunState.JUDGING, Event.DISAGREE): RunState.ESCALATED,
}

_TERMINAL = {
    RunState.SUCCESS,
    RunState.ESCALATED,
    RunState.TERMINAL_FAIL,
    RunState.INFRA_ERROR,
    RunState.OUTCOME_UNKNOWN,
    RunState.ABORTED,
}


def reduce(state: RunState, event: Event) -> RunState:
    if state in _TERMINAL:
        raise ValueError(f"terminal state cannot transition: {state}")
    if event is Event.SESSION_LOST:
        return RunState.OUTCOME_UNKNOWN
    if event is Event.ABORT:
        return RunState.ABORTED
    try:
        return _TRANSITIONS[(state, event)]
    except KeyError as exc:
        raise ValueError(f"invalid transition: {state} + {event}") from exc
