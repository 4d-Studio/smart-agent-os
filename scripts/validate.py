#!/usr/bin/env python3
"""Validate a smart agent definition (markdown with YAML frontmatter).

Zero dependencies (python3 stdlib only). The frontmatter IS valid YAML, but
this validator deliberately parses only the subset the author skill emits
(documented in SCHEMA.md "The YAML subset"):

  - mappings and sequences nested by consistent space indentation (no tabs)
  - sequence-of-mappings items written as "- key: value"
  - scalars: bare strings, 'single'/"double" quoted strings, ints, floats,
    true/false/null, and the empties [] and {}
  - block scalars: "key: |" (literal, newlines kept) and "key: >" (folded)
  - json_schema values as SINGLE-LINE inline JSON: json_schema: {"type": ...}
  - full-line # comments (inline trailing comments are NOT supported)

If a hand edit strays outside this subset the parser refuses it with a line
number. Re-run this validator after every edit.

Usage:
  validate.py <agent.md>                    validate; exit 0/1
  validate.py --json <agent.md>             validate, dump frontmatter as JSON
  validate.py --contract <workflow-id> <agent.md>
                                            check the workflow's output
                                            contract against the filesystem
                                            (paths relative to $PWD); exit 0/1
"""

import json
import os
import re
import sys

SLUG = re.compile(r"^[a-z0-9][a-z0-9._-]*$")
KEY = re.compile(r"^([A-Za-z0-9_-]+):(.*)$")


class ParseError(Exception):
    pass


# ---------------------------------------------------------------- mini-YAML


def _indent(line):
    return len(line) - len(line.lstrip(" "))


def _scalar(text, lineno):
    s = text.strip()
    if s.startswith("{") or s.startswith("["):
        try:
            return json.loads(s)
        except ValueError as e:
            raise ParseError(
                "line %d: inline {...}/[...] values must be single-line JSON (%s)"
                % (lineno, e)
            )
    if len(s) >= 2 and s[0] == s[-1] and s[0] in "'\"":
        return s[1:-1]
    if s == "true":
        return True
    if s == "false":
        return False
    if s in ("null", "~"):
        return None
    for cast in (int, float):
        try:
            return cast(s)
        except ValueError:
            pass
    return s


def _skippable(line):
    return not line.strip() or line.strip().startswith("#")


def _block_scalar(lines, i, key_indent, style):
    """Collect a | or > block: lines indented deeper than the key line."""
    got = []
    while i < len(lines):
        line = lines[i]
        if line.strip() and _indent(line) <= key_indent:
            break
        got.append(line)
        i += 1
    while got and not got[-1].strip():
        got.pop()
    if not got:
        return "", i
    strip = min(_indent(l) for l in got if l.strip())
    got = [l[strip:] if l.strip() else "" for l in got]
    if style == "|":
        return "\n".join(got), i
    return " ".join(l for l in got if l), i  # folded: blank lines dropped


def _node(lines, i, min_indent):
    """Parse the block starting at the next content line (indent >= min_indent)."""
    while i < len(lines) and _skippable(lines[i]):
        i += 1
    if i >= len(lines) or _indent(lines[i]) < min_indent:
        return None, i
    ind = _indent(lines[i])
    if lines[i].lstrip().startswith("- ") or lines[i].strip() == "-":
        return _sequence(lines, i, ind)
    return _mapping(lines, i, ind)


def _mapping(lines, i, ind):
    out = {}
    while i < len(lines):
        line = lines[i]
        if _skippable(line):
            i += 1
            continue
        if "\t" in line[: _indent(line) + 1]:
            raise ParseError("line %d: tabs are not allowed in indentation" % (i + 1))
        cur = _indent(line)
        if cur < ind:
            break
        if cur > ind:
            raise ParseError("line %d: unexpected indent" % (i + 1))
        m = KEY.match(line.strip())
        if not m:
            raise ParseError(
                "line %d: expected 'key: value', got %r" % (i + 1, line.strip())
            )
        key, rest = m.group(1), m.group(2).strip()
        lineno = i + 1
        i += 1
        if rest in ("|", ">"):
            val, i = _block_scalar(lines, i, cur, rest)
        elif rest == "":
            val, i = _node(lines, i, cur + 1)
        else:
            val = _scalar(rest, lineno)
        if key in out:
            raise ParseError("line %d: duplicate key %r" % (lineno, key))
        out[key] = val
    return out, i


def _sequence(lines, i, ind):
    out = []
    while i < len(lines):
        line = lines[i]
        if _skippable(line):
            i += 1
            continue
        cur = _indent(line)
        if cur < ind:
            break
        stripped = line.strip()
        if not stripped.startswith("- ") and stripped != "-":
            break
        content = stripped[2:] if stripped.startswith("- ") else ""
        if content and KEY.match(content):
            # "- key: value" mapping item: treat the dash as indentation and
            # parse a mapping whose keys sit at column cur+2.
            lines[i] = " " * (cur + 2) + content
            val, i = _mapping(lines, i, cur + 2)
            out.append(val)
        elif content:
            out.append(_scalar(content, i + 1))
            i += 1
        else:
            val, i = _node(lines, i + 1, cur + 1)
            out.append(val)
    return out, i


def parse_frontmatter(text):
    lines = [l.rstrip("\r") for l in text.split("\n")]
    if not lines or lines[0].strip() != "---":
        raise ParseError("file must start with a '---' frontmatter fence")
    try:
        end = next(
            n for n in range(1, len(lines)) if lines[n].strip() in ("---", "...")
        )
    except StopIteration:
        raise ParseError("frontmatter fence '---' is never closed")
    # keep a placeholder for the opening fence so reported line numbers
    # match the file, not the frontmatter slice
    body = ["# ---"] + lines[1:end]
    val, i = _node(body, 0, 0)
    while i < len(body) and _skippable(body[i]):
        i += 1
    if i < len(body):
        raise ParseError("line %d: content outside the top-level mapping" % (i + 1))
    if not isinstance(val, dict):
        raise ParseError("frontmatter must be a mapping")
    return val


# --------------------------------------------------------------- validation


def _req_str(d, key, where, errs):
    v = d.get(key)
    if not isinstance(v, str) or not v.strip():
        errs.append("%s.%s: required, must be a non-empty string" % (where, key))
        return None
    return v


def _check_trigger(t, where, errs):
    if not isinstance(t, str) or not t.strip():
        errs.append("%s.trigger: required — 'manual' or a 5-field cron string" % where)
        return
    if t.strip() == "manual":
        return
    if len(t.split()) != 5:
        errs.append(
            "%s.trigger: %r is neither 'manual' nor a 5-field cron string" % (where, t)
        )


def _check_rel_path(p, where, errs):
    if p is None:
        return
    if os.path.isabs(p) or p.startswith("..") or "/../" in p:
        errs.append(
            "%s: path %r must be relative to the project root (no /, no ..)"
            % (where, p)
        )


def validate(d):
    errs = []
    if not isinstance(d, dict):
        return ["frontmatter must be a mapping"]

    aid = d.get("id")
    if not isinstance(aid, str) or not SLUG.match(aid or ""):
        errs.append("id: required, a slug like 'daily-fact'")

    goal = d.get("goal")
    if not isinstance(goal, dict):
        errs.append("goal: required, a mapping with statement/serves/out_of_scope")
    else:
        for k in ("statement", "serves", "out_of_scope"):
            _req_str(goal, k, "goal", errs)

    wfs = d.get("workflows")
    scheduled = []
    if not isinstance(wfs, list) or not wfs:
        errs.append("workflows: required, a non-empty list")
        wfs = []
    seen = set()
    for n, wf in enumerate(wfs):
        where = "workflows[%d]" % n
        if not isinstance(wf, dict):
            errs.append("%s: must be a mapping" % where)
            continue
        wid = wf.get("id")
        if not isinstance(wid, str) or not SLUG.match(wid or ""):
            errs.append("%s.id: required, a slug" % where)
        elif wid in seen:
            errs.append("%s.id: duplicate workflow id %r" % (where, wid))
        else:
            seen.add(wid)
        _req_str(wf, "description", where, errs)
        _check_trigger(wf.get("trigger"), where, errs)
        if isinstance(wf.get("trigger"), str) and wf["trigger"].strip() != "manual":
            scheduled.append(wid or where)
        _req_str(wf, "instructions", where, errs)
        oc = wf.get("output_contract")
        if not isinstance(oc, dict):
            errs.append("%s.output_contract: required, a mapping with kind" % where)
            continue
        kind = oc.get("kind")
        if kind not in ("artifact", "structured", "message"):
            errs.append(
                "%s.output_contract.kind: must be artifact | structured | message"
                % where
            )
        if kind in ("artifact", "structured"):
            p = _req_str(oc, "path", where + ".output_contract", errs)
            _check_rel_path(p, where + ".output_contract.path", errs)
        if kind == "structured" and "json_schema" in oc:
            if not isinstance(oc["json_schema"], dict):
                errs.append(
                    "%s.output_contract.json_schema: must be a JSON object "
                    "(single-line inline JSON)" % where
                )
        if kind == "message" and oc.get("path"):
            errs.append("%s.output_contract: kind message takes no path" % where)

    evals = d.get("evals")
    if not isinstance(evals, list):
        errs.append("evals: required, a list (use 'evals: []' for none)")
        evals = []
    eseen = set()
    for n, ev in enumerate(evals):
        where = "evals[%d]" % n
        if not isinstance(ev, dict):
            errs.append("%s: must be a mapping" % where)
            continue
        eid = ev.get("id")
        if not isinstance(eid, str) or not SLUG.match(eid or ""):
            errs.append("%s.id: required, a slug" % where)
        elif eid in eseen:
            errs.append("%s.id: duplicate eval id %r" % (where, eid))
        else:
            eseen.add(eid)
        kind = ev.get("kind")
        if kind not in ("script", "judged"):
            errs.append("%s.kind: must be script | judged" % where)
        if kind == "script":
            _req_str(ev, "cmd", where, errs)
        if kind == "judged":
            _req_str(ev, "criteria", where, errs)
        if "retry" in ev and not isinstance(ev["retry"], bool):
            errs.append("%s.retry: must be true or false" % where)

    if not evals and scheduled and d.get("no_evals_confirmed") is not True:
        errs.append(
            "evals: empty, but workflow(s) %s run on a schedule. Evals are "
            "human-authored — add them, or record the human's explicit "
            "confirmation with 'no_evals_confirmed: true' "
            "(\"no quality gate — you'll only know it's bad by reading outputs\")"
            % ", ".join(repr(s) for s in scheduled)
        )

    rep = d.get("report")
    if not isinstance(rep, dict):
        errs.append("report: required, a mapping with path and must_include")
    else:
        p = _req_str(rep, "path", "report", errs)
        _check_rel_path(p, "report.path", errs)
        mi = rep.get("must_include")
        if not isinstance(mi, list) or any(
            not isinstance(s, str) or not s.strip() for s in mi
        ):
            errs.append(
                "report.must_include: required, a list of non-empty strings "
                "(use [] for none)"
            )
    return errs


# ------------------------------------------------- output-contract checking


def _check_schema(data, schema, path):
    """Minimal JSON-schema subset: type, required, properties, items."""
    fails = []
    t = schema.get("type")
    types = {
        "object": dict,
        "array": list,
        "string": str,
        "number": (int, float),
        "integer": int,
        "boolean": bool,
        "null": type(None),
    }
    if t in types:
        ok = isinstance(data, types[t])
        if t in ("number", "integer") and isinstance(data, bool):
            ok = False  # python bool is an int; JSON says it is not a number
        if not ok:
            fails.append("%s: expected %s, got %s" % (path, t, type(data).__name__))
            return fails
    if isinstance(data, dict):
        for k in schema.get("required", []):
            if k not in data:
                fails.append("%s: missing required key %r" % (path, k))
        for k, sub in schema.get("properties", {}).items():
            if k in data and isinstance(sub, dict):
                fails += _check_schema(data[k], sub, "%s.%s" % (path, k))
    if isinstance(data, list) and isinstance(schema.get("items"), dict):
        for n, item in enumerate(data):
            fails += _check_schema(item, schema["items"], "%s[%d]" % (path, n))
    return fails


def check_contract(d, wf_id):
    wf = next(
        (w for w in d.get("workflows", []) if isinstance(w, dict) and w.get("id") == wf_id),
        None,
    )
    if wf is None:
        return ["workflow %r not found in the definition" % wf_id]
    oc = wf.get("output_contract", {})
    kind = oc.get("kind")
    if kind == "message":
        return []  # checked by the gate against the final assistant message
    p = oc.get("path", "")
    if not os.path.isfile(p):
        return [
            "output_contract (%s): required file %r does not exist — create it "
            "at exactly that path" % (kind, p)
        ]
    if os.path.getsize(p) == 0:
        return ["output_contract (%s): %r exists but is empty" % (kind, p)]
    if kind == "structured":
        try:
            with open(p) as f:
                data = json.load(f)
        except ValueError as e:
            return ["output_contract (structured): %r is not valid JSON: %s" % (p, e)]
        schema = oc.get("json_schema")
        if isinstance(schema, dict):
            return [
                "output_contract (structured): %s" % m
                for m in _check_schema(data, schema, "$")
            ]
    return []


# --------------------------------------------------------------------- main


def main(argv):
    mode, wf_id = "validate", None
    args = argv[1:]
    if args and args[0] == "--json":
        mode, args = "json", args[1:]
    elif args and args[0] == "--contract":
        if len(args) < 2:
            print("usage: validate.py --contract <workflow-id> <agent.md>", file=sys.stderr)
            return 2
        mode, wf_id, args = "contract", args[1], args[2:]
    if len(args) != 1:
        print(__doc__.strip(), file=sys.stderr)
        return 2

    try:
        with open(args[0]) as f:
            text = f.read()
    except OSError as e:
        print("cannot read %s: %s" % (args[0], e), file=sys.stderr)
        return 1

    try:
        d = parse_frontmatter(text)
    except ParseError as e:
        print("%s: PARSE ERROR — %s" % (args[0], e), file=sys.stderr)
        return 1

    errs = validate(d)
    if errs:
        print("%s: INVALID (%d error%s)" % (args[0], len(errs), "s" if len(errs) > 1 else ""), file=sys.stderr)
        for e in errs:
            print("  - " + e, file=sys.stderr)
        return 1

    if mode == "json":
        json.dump(d, sys.stdout, indent=2)
        print()
        return 0
    if mode == "contract":
        fails = check_contract(d, wf_id)
        for f_ in fails:
            print(f_)
        return 1 if fails else 0
    print("%s: OK" % args[0])
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
