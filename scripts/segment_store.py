"""완성된 세그먼트 음성의 로컬 보관소 — 타임아웃 뒤 이어 만들기용.

파일 하나 = JSON 헤더 한 줄 + float32 샘플 원본. 합성 결과를 그대로(무손실) 담으므로
이어 만든 음성도 한 번에 만든 것과 같은 방식으로 합쳐진다.
표준 라이브러리만 써서 모델 환경 없이도 동작한다.
"""
import array, hashlib, json, math, os, pathlib

FORMAT = 1


def file_sha256(path):
    return hashlib.sha256(pathlib.Path(path).read_bytes()).hexdigest()


def segment_key(**fields):
    """음성 내용을 결정하는 모든 값의 해시. 하나라도 바뀌면 다른 키가 된다."""
    blob = json.dumps({"format": FORMAT, **fields}, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()


def segment_path(directory, index, key):
    return pathlib.Path(directory) / f"{index:02d}-{key[:16]}.seg"


def _usable(samples):
    if not samples or len(samples) % 4:
        return False
    values = array.array("f")
    values.frombytes(samples)
    return all(map(math.isfinite, values)) and any(values)


def save(path, key, samples, sample_rate):
    """임시 파일에 다 쓴 뒤 이름을 바꾼다. 도중에 죽어도 반쯤 쓰인 파일이 재사용되지 않는다."""
    if not _usable(samples):
        return False
    header = {"key": key, "sample_rate": sample_rate, "bytes": len(samples),
              "sha256": hashlib.sha256(samples).hexdigest()}
    path = pathlib.Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    with open(tmp, "wb") as f:
        f.write(json.dumps(header).encode("ascii") + b"\n")
        f.write(samples)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
    return True


def load(path, key, sample_rate):
    """키·길이·해시가 모두 맞을 때만 샘플을 돌려준다. 조금이라도 다르면 None(새로 합성)."""
    try:
        with open(path, "rb") as f:
            header = json.loads(f.readline())
            samples = f.read()
        ok = (header["key"] == key and header["sample_rate"] == sample_rate
              and header["bytes"] == len(samples)
              and header["sha256"] == hashlib.sha256(samples).hexdigest()
              and _usable(samples))
        return samples if ok else None
    except (OSError, ValueError, KeyError, TypeError):
        return None
