"""합성 대역. 텍스트·보이스로 정해지는 짧은 음성을 만들고, 호출을 STUB_LOG에 남긴다.
STUB_HANG이 들어간 문단에서는 멈춰 타임아웃을 재현한다."""
import hashlib, os, time
import numpy as np


class _Out:
    def __init__(self, audio):
        self.speech_outputs = [audio]


class VibeVoiceForConditionalGenerationInference:
    @classmethod
    def from_pretrained(cls, path, **_):
        return cls()

    def to(self, _): pass
    def eval(self): pass
    def set_ddpm_inference_steps(self, num_steps): pass

    def generate(self, text, voice, **_):
        text = text.removeprefix("Speaker 1: ")
        with open(os.environ["STUB_LOG"], "a") as f:
            f.write(text + "\n")
        if os.environ.get("STUB_HANG") and os.environ["STUB_HANG"] in text:
            time.sleep(600)
        seed = hashlib.sha256((text + os.path.basename(voice)).encode()).digest()
        return _Out(np.ndarray("f", [b / 256 for b in seed]))
