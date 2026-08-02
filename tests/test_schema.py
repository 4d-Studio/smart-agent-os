import json
from pathlib import Path

import jsonschema

from tests.test_core import VALID_SOURCE
from workflow_factory.compiler import compile_workflow, parse_source


def test_published_schemas_accept_compiler_artifacts() -> None:
    root = Path(__file__).parents[1]
    compiled = compile_workflow(parse_source(VALID_SOURCE))
    source_schema = json.loads((root / "schemas/workflow-source.schema.json").read_text())
    ir_schema = json.loads((root / "schemas/workflow-ir.schema.json").read_text())
    lock_schema = json.loads((root / "schemas/workflow-lock.schema.json").read_text())
    jsonschema.Draft202012Validator.check_schema(source_schema)
    jsonschema.validate(parse_source(VALID_SOURCE), source_schema)
    jsonschema.validate(compiled.ir, ir_schema)
    jsonschema.validate(compiled.lock, lock_schema)
