import asyncio
import os
from typing import Any, Tuple

import numpy as np
from PIL import Image
from scrypted_sdk import ObjectsDetected

from predict.clip import ClipEmbedding

from .rknn_model import RKNNModel


# These are too large for the GitHub repository that has the other models.
model_download_tmpl = 'https://huggingface.co/scrypted/plugin-models/resolve/main/rknn/clip/{}_{}.rknn'


class RKNNClipEmbedding(ClipEmbedding):
    model: Tuple[RKNNModel, RKNNModel]

    def initModel(self) -> Tuple[RKNNModel, RKNNModel]:
        return self.loadModel('clip_text'), self.loadModel('clip_vision')

    def loadModel(self, model: str) -> RKNNModel:
        model_download = model_download_tmpl.format(model, self.plugin.cpu)
        model_path = self.downloadFile(model_download, os.path.basename(model_download))
        # one worker, since every worker needs its own copy of these large models
        return RKNNModel(model_path, model, lambda *args, **kwargs: self.print(*args, **kwargs), max_workers=1)

    async def detect_once(self, input: Image.Image, settings: Any, src_size, cvss) -> ObjectsDetected:
        def prepare():
            inputs = self.processor(images=input, return_tensors='np')
            # the processor prepares NCHW, RKNNLite expects NHWC by default
            return np.ascontiguousarray(inputs['pixel_values'].transpose((0, 2, 3, 1)))

        _, vision_model = self.model
        input_tensor = await asyncio.to_thread(prepare)
        image_embeds = await vision_model.predict(input_tensor)
        return {
            # the shared code returns the embedding through the detection result
            'detections': [{'embedding': bytearray(image_embeds.astype(np.float32).tobytes())}],
            'inputDimensions': src_size,
        }

    async def getTextEmbedding(self, input: str) -> bytearray:
        def prepare():
            inputs = self.processor(text=input, return_tensors='np', padding='max_length', truncation=True)
            return inputs['input_ids'].astype(np.int64), inputs['attention_mask'].astype(np.int64)

        text_model, _ = self.model
        input_ids, attention_mask = await asyncio.to_thread(prepare)
        text_embeds = await text_model.predict(input_ids, attention_mask)
        return bytearray(text_embeds.astype(np.float32).tobytes())
