"""Independent offline RFC 8785 vector check. Requires the hashed test dependency."""
import hashlib
import json
import pathlib
import sys
import rfc8785

def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result

def parse(source):
    # ECMAScript JSON numbers are binary64, including integer tokens.
    return json.loads(source, object_pairs_hook=unique, parse_int=float,
                      parse_float=float, parse_constant=lambda _: (_ for _ in ()).throw(ValueError("nonfinite")))

for vector in json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")):
    actual = rfc8785.dumps(parse(vector["input"]))
    expected = vector["canonical"].encode("utf-8")
    if actual != expected or hashlib.sha256(actual).hexdigest() != vector["sha256"]:
        raise AssertionError(vector["id"])
for invalid in ['{"a":1,"a":2}', '"\\ud800"', '{"\\udfff":1}', '1e400']:
    try:
        rfc8785.dumps(parse(invalid))
    except (ValueError, UnicodeError, rfc8785.CanonicalizationError):
        continue
    raise AssertionError("accepted invalid JSON input")
print("RFC 8785 Python vectors passed")
