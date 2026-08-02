from __future__ import annotations

import json
import uuid
from dataclasses import asdict
from pathlib import Path
from typing import Any, Callable

from .capabilities import preflight
from .checks import check_report
from .events import EventLedger
from .judging import evaluate
from .models import Failure
from .retries import route_failure
from .runtime import Event, RunState, reduce
from .validation import digest, validate_inputs


class ConfigError(ValueError):
    pass


def _load_config(path: Path) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError) as exc:
        raise ConfigError(f"invalid_config: {exc}") from exc
    required = {"project_root", "available_tools", "configured_env_names", "model_profiles"}
    if not isinstance(value, dict) or set(value) != required:
        raise ConfigError(f"invalid_config: expected exactly {sorted(required)}")
    if not isinstance(value["project_root"], str) or not Path(value["project_root"]).is_absolute():
        raise ConfigError("invalid_config: project_root must be an absolute path")
    if not all(isinstance(value[name], list) and all(isinstance(item, str) for item in value[name]) for name in ("available_tools", "configured_env_names")):
        raise ConfigError("invalid_config: tool and environment names must be string arrays")
    profiles = value["model_profiles"]
    if not isinstance(profiles, dict) or not profiles:
        raise ConfigError("invalid_config: model_profiles must be a non-empty object")
    for name, profile in profiles.items():
        if not isinstance(name, str) or not isinstance(profile, dict) or set(profile) != {"provider", "model", "family"}:
            raise ConfigError("invalid_config: every model profile requires provider, model, and family")
        if not all(isinstance(profile[key], str) and profile[key] for key in profile):
            raise ConfigError("invalid_config: model profile values must be non-empty strings")
    return value


class Service:
    def __init__(self, home: Path, *, llm: Callable[..., dict[str, Any]] | None = None) -> None:
        self.home = Path(home)
        self.config = _load_config(self.home / "config.json")
        self.project_root = Path(self.config["project_root"]).resolve()
        self.ledger = EventLedger(self.home / "events.jsonl")
        self.llm = llm

    def _workflow(self, workflow_id: str) -> tuple[dict, dict]:
        envelope = json.loads((self.home / "approved" / f"{workflow_id}.json").read_text())
        workflow, lock = envelope["workflow"], envelope["lock"]
        if lock.get("ir_digest") != digest(workflow):
            raise ValueError("digest_mismatch")
        if lock.get("compiler_version") != workflow.get("compiler_version"):
            raise ValueError("compiler_version_mismatch")
        return workflow, lock

    def _append(self, run_id: str, state: str, data: dict | None = None) -> dict:
        self.ledger.append(run_id, state, data or {})
        return {"run_id": run_id, "state": state, **(data or {})}

    def _transition(self, run_id: str, event: Event, data: dict | None = None) -> dict:
        current = RunState(self.status(run_id)["state"])
        target = reduce(current, event)
        payload = {"transition": event.value, **(data or {})}
        return self._append(run_id, target.value, payload)

    def start(
        self,
        workflow_id: str,
        inputs: dict,
        *,
        occurrence_id: str | None = None,
        hermes_execution_id: str | None = None,
    ) -> dict:
        run_id = str(uuid.uuid4())
        self._append(
            run_id,
            "created",
            {
                "workflow_id": workflow_id,
                "inputs": inputs,
                "occurrence_id": occurrence_id,
                "hermes_execution_id": hermes_execution_id,
            },
        )
        try:
            workflow, lock = self._workflow(workflow_id)
        except Exception as exc:
            return self._transition(run_id, Event.PREFLIGHT_FAIL, {"failures": [{"code": str(exc), "message": str(exc)}]})

        try:
            validate_inputs(workflow["input_contract"], inputs)
        except Exception as exc:
            return self._transition(run_id, Event.PREFLIGHT_FAIL, {"failures": [{"code": "invalid_inputs", "message": str(exc)}]})

        failures = preflight(
            workflow,
            project_root=self.project_root,
            available_tools=set(self.config.get("available_tools", [])),
            configured_env_names=set(self.config.get("configured_env_names", [])),
        )
        if workflow["execution"]["side_effect_class"] != "read_only":
            failures.append(Failure("side_effects_disabled", "v0.1 executes read-only workflows only"))
        required_profile = workflow["execution"]["executor_model_profile"]
        if required_profile not in self.config.get("model_profiles", {}):
            failures.append(Failure("missing_model_profile", required_profile))
        if failures:
            return self._transition(run_id, Event.PREFLIGHT_FAIL, {"failures": [asdict(failure) for failure in failures]})
        return self._transition(
            run_id,
            Event.PREFLIGHT_OK,
            {
                "workflow_id": workflow_id,
                "workflow_digest": lock["ir_digest"],
                "executor_profile": required_profile,
                "attempt": 0,
                "instructions": workflow["instructions"],
            },
        )

    def submit(self, run_id: str, report: dict) -> dict:
        status = self.status(run_id)
        if status["state"] != "executing":
            raise ValueError(f"run is not executing: {status['state']}")
        created = next(event for event in self.ledger.events() if event["run_id"] == run_id and event["type"] == "workflow.created")
        workflow, _ = self._workflow(created["data"]["workflow_id"])
        self._transition(run_id, Event.SUBMITTED)
        failures = check_report(report, workflow["report"]["required_sections"], self.project_root)
        if failures:
            return self._failure(run_id, workflow, [asdict(failure) for failure in failures])

        criteria = workflow["evaluations"]["semantic"]
        if not criteria:
            return self._transition(run_id, Event.COMPLETE, {"report": report})
        self._transition(run_id, Event.CHECKS_PASS)
        if self.llm is None:
            return self._transition(run_id, Event.JUDGE_ERROR, {"failures": [{"code": "judge_unavailable", "message": "judge LLM is unavailable"}]})
        profiles = self.config["model_profiles"]
        generator = profiles[workflow["execution"]["executor_model_profile"]]
        judge = profiles.get("judge")
        if not judge:
            return self._transition(run_id, Event.JUDGE_ERROR, {"failures": [{"code": "missing_model_profile", "message": "judge"}]})
        try:
            verdict = evaluate(
                artifact=report,
                criteria=criteria,
                llm=self.llm,
                generator_family=generator["family"],
                judge_family=judge["family"],
                judge_provider=judge["provider"],
                judge_model=judge["model"],
            )
        except Exception as exc:
            return self._transition(run_id, Event.JUDGE_ERROR, {"failures": [{"code": "judge_error", "message": str(exc)}]})
        auditor = profiles.get("auditor")
        audit = None
        if auditor:
            if auditor["family"] == judge["family"]:
                return self._transition(run_id, Event.JUDGE_ERROR, {"failures": [{"code": "auditor_not_independent", "message": auditor["family"]}]})
            try:
                audit = evaluate(
                    artifact=report,
                    criteria=criteria,
                    llm=self.llm,
                    generator_family=generator["family"],
                    judge_family=auditor["family"],
                    judge_provider=auditor["provider"],
                    judge_model=auditor["model"],
                )
            except Exception as exc:
                return self._transition(run_id, Event.JUDGE_ERROR, {"failures": [{"code": "auditor_error", "message": str(exc)}]})
            if audit["verdict"] != verdict["verdict"]:
                return self._transition(
                    run_id,
                    Event.DISAGREE,
                    {"reason": "judge_auditor_disagreement", "judge": verdict, "auditor": audit, "report": report},
                )
        if verdict["verdict"] == "abstain":
            return self._transition(
                run_id,
                Event.DISAGREE,
                {"reason": "judge_abstained", "judge": verdict, "auditor": audit, "report": report},
            )
        if verdict["verdict"] == "fail":
            failures = [{"code": "semantic_fail", "message": item["steering"]} for item in verdict["criteria"] if item["verdict"] == "fail"]
            return self._failure(run_id, workflow, failures, judge=verdict, auditor=audit)
        return self._transition(run_id, Event.JUDGE_PASS, {"report": report, "judge": verdict, "auditor": audit})

    def _failure(self, run_id: str, workflow: dict, failures: list[dict], **evidence: Any) -> dict:
        current = RunState(self.status(run_id)["state"])
        failure_event = Event.CHECKS_FAIL if current is RunState.CHECKING else Event.JUDGE_FAIL
        self._transition(run_id, failure_event, {"failures": failures, **evidence})
        attempts = [
            event["data"].get("attempt", 0)
            for event in self.ledger.events()
            if event["run_id"] == run_id and event["type"] == "workflow.executing"
        ]
        attempt = attempts[-1]
        route = route_failure(
            workflow["execution"]["side_effect_class"],
            attempt=attempt,
            cap=workflow["execution"]["retry_cap"],
            outcome_known=True,
        )
        steering = "; ".join(failure["message"] for failure in failures if failure.get("message"))
        data = {"attempt": attempt, "failures": failures, "steering": steering, **evidence}
        if route == "retry":
            data["attempt"] = attempt + 1
            return self._transition(run_id, Event.RETRY, data)
        return self._transition(run_id, Event.CAP_REACHED, data)

    def status(self, run_id: str) -> dict:
        return self.ledger.project(run_id)

    def abort(self, run_id: str, reason: str) -> dict:
        return self._transition(run_id, Event.ABORT, {"reason": reason})

    def on_session_end(self, occurrence_id: str) -> list[str]:
        created = [event for event in self.ledger.events() if event["type"] == "workflow.created" and event["data"].get("occurrence_id") == occurrence_id]
        changed: list[str] = []
        for event in created:
            if self.status(event["run_id"])["state"] == "executing":
                self._transition(event["run_id"], Event.SESSION_LOST)
                changed.append(event["run_id"])
        return changed

