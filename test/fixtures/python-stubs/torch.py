"""테스트용 torch 대역."""
float32, float16, bfloat16 = "float32", "float16", "bfloat16"


def is_tensor(_):
    return False


class mps:
    @staticmethod
    def empty_cache():
        pass
