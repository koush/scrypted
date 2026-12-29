import asyncio
import concurrent.futures
import threading

import numpy as np
from rknnlite.api import RKNNLite


rknn_verbose = False


class RKNNModel:
    # Each worker loads its own copy of the model.
    def __init__(self, model_path, name, print, max_workers=3) -> None:
        self.rknn_runtimes = {}

        def executor_initializer():
            thread_name = threading.current_thread().name
            rknn = RKNNLite(verbose=rknn_verbose)
            ret = rknn.load_rknn(model_path)
            if ret != 0:
                raise RuntimeError('Failed to load model: {}'.format(ret))

            ret = rknn.init_runtime()
            if ret != 0:
                raise RuntimeError('Failed to init runtime: {}'.format(ret))

            self.rknn_runtimes[thread_name] = rknn
            print('RKNNLite runtime initialized on thread {}'.format(thread_name))

        self.executor = concurrent.futures.ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix=name, initializer=executor_initializer)

    async def predict(self, *input_tensors: np.ndarray) -> np.ndarray:
        def inference():
            rknn = self.rknn_runtimes[threading.current_thread().name]
            return rknn.inference(inputs=list(input_tensors))[0]

        return await asyncio.wrap_future(self.executor.submit(inference))
