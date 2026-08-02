from dataclasses import dataclass


@dataclass(frozen=True)
class Failure:
    code: str
    message: str
