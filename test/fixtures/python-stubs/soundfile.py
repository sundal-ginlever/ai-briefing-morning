"""테스트용 soundfile 대역 — 샘플을 글자로 적어 업로드 내용을 비교할 수 있게 한다."""


def write(path, samples, rate):
    with open(path, "w") as f:
        f.write(f"{rate} {samples.tobytes().hex()}")
