import os

import numpy as np
from PIL import Image

from predict.face_recognize import FaceRecognizeDetection

from .rknn_model import RKNNModel


FACE_RECOGNITION_NATIVE_ID = "facerecognition"

# The models must be converted for each CPU. Only list CPUs with models that have been published and tested.
face_recognition_cpus = ['rk3588']

model_download_tmpl = 'https://huggingface.co/scrypted/plugin-models/resolve/main/rknn/{0}/{0}_{1}.rknn'


class RKNNFaceRecognition(FaceRecognizeDetection):
    detectModel: RKNNModel
    faceModel: RKNNModel

    def downloadModel(self, model: str) -> RKNNModel:
        model_download = model_download_tmpl.format(model, self.plugin.cpu)
        model_path = self.downloadFile(model_download, os.path.basename(model_download))
        return RKNNModel(model_path, model, lambda *args, **kwargs: self.print(*args, **kwargs))

    async def predictDetectModel(self, input: Image.Image) -> np.ndarray:
        # RKNNLite expects NHWC by default
        input_tensor = np.expand_dims(np.asarray(input), axis=0).astype(np.float32) / 255.0
        output = await self.detectModel.predict(input_tensor)
        return output[0]

    async def predictFaceModel(self, prepareTensor: np.ndarray) -> np.ndarray:
        # the shared code prepares NCHW, RKNNLite expects NHWC by default
        input_tensor = np.ascontiguousarray(prepareTensor.transpose((0, 2, 3, 1)))
        return await self.faceModel.predict(input_tensor)
