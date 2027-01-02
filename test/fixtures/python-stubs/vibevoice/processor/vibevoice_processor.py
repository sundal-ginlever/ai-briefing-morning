class VibeVoiceProcessor:
    tokenizer = None

    @classmethod
    def from_pretrained(cls, path):
        return cls()

    def __call__(self, text, voice_samples, **_):
        return {"text": text[0], "voice": voice_samples[0][0]}
