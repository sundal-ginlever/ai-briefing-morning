"""테스트용 numpy 대역 — vibevoice_relay.py가 쓰는 함수만."""
import array

float32 = "f"


class ndarray(array.array):
    def reshape(self, _):
        return self


def asarray(x, dtype=float32):
    return x


def zeros(n, dtype=float32):
    return ndarray("f", bytes(4 * n))


def frombuffer(b, dtype=float32):
    return ndarray("f", b)


def concatenate(parts):
    out = ndarray("f")
    for p in parts:
        out.extend(p)
    return out
