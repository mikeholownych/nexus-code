"""Independent offline EC-1 proposal profile checks. Uses only Python's standard library."""
import hashlib
import json
import sys
from decimal import Decimal

MAX_INTEGER = 9007199254740991


def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result


def parse(raw):
    return json.loads(raw.decode("utf-8", errors="strict"), object_pairs_hook=unique,
                      parse_float=Decimal,
                      parse_constant=lambda _: (_ for _ in ()).throw(ValueError("nonfinite")))


def canonical(value):
    def encode(v):
        if v is None or type(v) is bool:
            return json.dumps(v)
        if type(v) in (int, Decimal):
            if not -MAX_INTEGER <= v <= MAX_INTEGER or v != int(v):
                raise ValueError("unsafe integer")
            return str(int(v))
        if type(v) is str:
            v.encode("utf-8", errors="strict")
            return json.dumps(v, ensure_ascii=False, separators=(",", ":"))
        if type(v) is list:
            return "[" + ",".join(encode(x) for x in v) + "]"
        if type(v) is dict:
            keys = sorted(v, key=lambda k: k.encode("utf-16-be", errors="strict"))
            return "{" + ",".join(encode(k) + ":" + encode(v[k]) for k in keys) + "}"
        raise ValueError("unsupported value")
    return encode(value).encode("utf-8")


def self_test():
    for token in (b"2", b"2.0", b"2e0"):
        if canonical(parse(token)) != b"2":
            raise ValueError("integral representation mismatch")
    if canonical(parse(b"-0")) != b"0":
        raise ValueError("negative zero mismatch")
    if canonical(parse('{"😀":2,"\\ue000":1}'.encode())) != '{"😀":2,"\ue000":1}'.encode():
        raise ValueError("UTF-16 order mismatch")
    for token in (b'{"x":1,"x":2}', b'"\\ud800"', b'{"\\udfff":1}', b'"\xff"',
                  b"9007199254740992", b"1.5", b"1e400"):
        try:
            canonical(parse(token))
        except (ValueError, UnicodeError):
            continue
        raise ValueError("accepted invalid input")


if __name__ == "__main__":
    self_test()
    if sys.argv[1:] != ["--self-test"]:
        data = parse(sys.stdin.buffer.read())
        for vector in data["vectors"]:
            encoded = canonical(vector["input"])
            if encoded.hex() != vector["hex"] or "sha256:" + hashlib.sha256(encoded).hexdigest() != vector["digest"]:
                raise ValueError("vector mismatch")
        receipt = data["receipt"]
        preimage = canonical({key: receipt["receipt"][key] for key in data["receiptFields"]})
        if (preimage.hex() != receipt["preimage_hex"] or
                "sha256:" + hashlib.sha256(preimage).hexdigest() != receipt["receipt"]["digest"]):
            raise ValueError("receipt preimage mismatch")
    print("Python proposal profile passed")
