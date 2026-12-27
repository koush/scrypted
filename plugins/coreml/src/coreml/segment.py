from __future__ import annotations

import asyncio
import os
import traceback

import numpy as np

import coremltools as ct
from common import async_infer
from common import yolov9_seg
from predict.segment import Segmentation

prepareExecutor, predictExecutor = async_infer.create_executors("Segment")


class CoreMLSegmentation(Segmentation):
    def __init__(self, plugin, nativeId: str):
        super().__init__(plugin=plugin, nativeId=nativeId)

    def loadModel(self, name):
        model_path = self.plugin.downloadHuggingFaceModelLocalFallback(name)
        modelFile = os.path.join(model_path, f"{name}.mlpackage")
        model = ct.models.MLModel(modelFile)
        # get_spec() deep-copies the entire protobuf. The input name is fixed.
        self.input_name = model.get_spec().description.input[0].name
        return model

    async def detect_once(self, input, settings, src_size, cvss):
        def predict():
            out_dict = self.model.predict({self.input_name: input})

            # coremltools builds the output dict by iterating an unordered NSSet.
            # The prediction tensor is 3D (batch, channels, anchors) and the
            # prototype masks are 4D (batch, 32, h, w).
            pred = next(v for v in out_dict.values() if v.ndim == 3)
            proto = next(v for v in out_dict.values() if v.ndim == 4)
            pred = yolov9_seg.non_max_suppression(pred, nm=32)

            return self.process_segmentation_output(pred, proto)

        try:
            objs = await asyncio.get_event_loop().run_in_executor(
                predictExecutor, lambda: predict()
            )
        except:
            traceback.print_exc()
            raise

        ret = self.create_detection_result(objs, src_size, cvss)
        return ret
