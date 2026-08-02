# ADR 0003: Fixed evidence loop before graph
## Question
Should v0.1 include arbitrary nodes and edges?
## Evidence
Lunar separates harness, loop, and graph; the synthesis says traces must earn orchestration complexity.
## Recommendation
Use one pure, fixed transition reducer and add no generic graph engine.
## Rejected
DAG builders, dynamic routers, and agent swarms.
## Unknowns
Real traces may reveal a repeated handoff requiring one explicit node.
## Falsification
The pilot has a named recurring failure that the fixed loop cannot express.
