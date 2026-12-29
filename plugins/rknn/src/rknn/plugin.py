import asyncio
import concurrent.futures
import os
import platform
import threading
import traceback
from typing import Any, Coroutine, List, Tuple
import urllib.request

import numpy as np
from PIL.Image import Image
from rknnlite.api import RKNNLite

from common.yolo import parse_yolov9
from predict import PredictPlugin, Prediction
from predict.rectangle import Rectangle

import scrypted_sdk
from scrypted_sdk import DeviceProvider, ScryptedDeviceType, ScryptedInterface, Setting, Settings, SettingValue

# for Rockchip-optimized models, the postprocessing is slightly different from the original models
from .optimized.yolo import post_process, IMG_SIZE, CLASSES

from .face_recognition import FACE_RECOGNITION_NATIVE_ID, RKNNFaceRecognition, face_recognition_cpus
from .text_recognition import TEXT_RECOGNITION_NATIVE_ID, TextRecognition


rknn_verbose = False
CLIP_EMBEDDING_NATIVE_ID = "clipembedding"

# The models must be converted for each CPU. Only list CPUs with models that have been published and tested.
clip_embedding_cpus = ['rk3588']

lib_download = 'https://github.com/airockchip/rknn-toolkit2/raw/v2.0.0-beta0/rknpu2/runtime/Linux/librknn_api/aarch64/librknnrt.so'
model_download_tmpl = 'https://github.com/bjia56/scrypted-rknn/raw/main/models/{}_{}_optimized.rknn'
scrypted_model_download_tmpl = 'https://huggingface.co/scrypted/plugin-models/resolve/main/rknn/{0}/{0}_{1}.rknn'
lib_path = '/usr/lib/librknnrt.so'

# available for every supported CPU, used when there is no usable Scrypted model
fallback_model = 'yolov6n'
scrypted_yolov9_size = (320, 320)  # (width, height)
scrypted_yolov9_labels = {0: 'person', 1: 'vehicle', 2: 'animal'}

# Scrypted models must be converted for each CPU. Only list the ones that have been published and tested.
scrypted_models = {
    'rk3588': [
        'scrypted_yolov9c_relu_test',
        'scrypted_yolov9m_relu_test',
        'scrypted_yolov9s_relu_test',
        'scrypted_yolov9t_relu_test',
    ],
}

# Used as the default once the model is listed above for the CPU.
default_scrypted_models = {
    'rk3562': 'scrypted_yolov9t_relu_test',
    'rk3566': 'scrypted_yolov9t_relu_test',
    'rk3568': 'scrypted_yolov9t_relu_test',
    'rk3576': 'scrypted_yolov9s_relu_test',
    'rk3588': 'scrypted_yolov9s_relu_test',
}


def ensure_compatibility_and_get_cpu():
    err_msg = 'RKNN plugin is only supported on Linux/ARM64 platform with a Rockchip CPU'
    if platform.machine() != 'aarch64':
        raise RuntimeError(err_msg)

    if platform.system() != 'Linux':
        raise RuntimeError(err_msg)

    try:
        with open('/proc/device-tree/compatible') as f:
            device_compatible_str = f.read()
            if 'rk3562' in device_compatible_str:
                return 'rk3562'
            elif 'rk3566' in device_compatible_str:
                return 'rk3566'
            elif 'rk3568' in device_compatible_str:
                return 'rk3568'
            elif 'rk3576' in device_compatible_str:
                return 'rk3576'
            elif 'rk3588' in device_compatible_str:
                return 'rk3588'
            else:
                raise RuntimeError(err_msg)
    except IOError as e:
        print('Failed to read /proc/device-tree/compatible: {}'.format(e))
        print('If you are running this via Docker, ensure you are launching the container with --privileged option')
        raise


class RKNNPlugin(PredictPlugin, Settings, DeviceProvider):
    labels: dict
    rknn_runtimes: dict
    executor: concurrent.futures.ThreadPoolExecutor
    clip_embedding: Any = None
    face_recognition: RKNNFaceRecognition = None
    text_recognition: TextRecognition = None
    cpu: str

    def __init__(self, nativeId=None, forked=False):
        super().__init__(nativeId=nativeId, forked=forked)
        self.cpu = ensure_compatibility_and_get_cpu()
        self.rknn_runtimes = {}

        if not os.path.exists(lib_path):
            installation = os.environ.get('SCRYPTED_INSTALL_ENVIRONMENT')
            if installation in ('docker', 'lxc'):
                print('Downloading librknnrt.so from {}'.format(lib_download))
                urllib.request.urlretrieve(lib_download, lib_path)
            else:
                raise RuntimeError('librknnrt.so not found. Please download it from {} and place it at {}'.format(lib_download, lib_path))

        model = self.storage.getItem('model') or 'Default'
        if model not in self.get_available_models():
            print('Model {} is not available on {}, using the default'.format(model, self.cpu))
            model = 'Default'
        if model == 'Default':
            model = default_scrypted_models.get(self.cpu)
            if model not in self.get_available_models():
                model = fallback_model

        try:
            model_path = self.prepare_model(model)
        except Exception:
            if model == fallback_model:
                raise
            # keep the setting, so the selected model is tried again on the next restart
            traceback.print_exc()
            print('Unable to use model {}, falling back to {}'.format(model, fallback_model))
            model = fallback_model
            model_path = self.prepare_model(model)

        self.modelName = model
        self.scrypted_yolov9 = model.startswith('scrypted_yolov9')
        if self.scrypted_yolov9:
            self.labels = scrypted_yolov9_labels
        else:
            self.labels = {i: CLASSES[i] for i in range(len(CLASSES))}
        print('Using model {}'.format(model_path))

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

        self.executor = concurrent.futures.ThreadPoolExecutor(max_workers=3, thread_name_prefix=type(self).__name__, initializer=executor_initializer)

        if not self.forked:
            asyncio.create_task(self.discoverRecognitionModels())

    def get_available_models(self) -> List[str]:
        return ['Default'] + scrypted_models.get(self.cpu, []) + [fallback_model]

    def prepare_model(self, model: str) -> str:
        tmpl = model_download_tmpl if model == fallback_model else scrypted_model_download_tmpl
        model_download = tmpl.format(model, self.cpu)
        model_path = self.downloadFile(model_download, os.path.basename(model_download))

        test_rknn = RKNNLite(verbose=rknn_verbose)
        try:
            ret = test_rknn.load_rknn(model_path)
            if ret != 0:
                raise RuntimeError('Failed to load model: {}'.format(ret))

            ret = test_rknn.init_runtime()
            if ret != 0:
                raise RuntimeError('Failed to init runtime: {}'.format(ret))
        finally:
            test_rknn.release()

        return model_path

    async def getSettings(self) -> List[Setting]:
        return [
            {
                'key': 'model',
                'title': 'Model',
                'description': 'The detection model used to find objects. The Scrypted models detect people, vehicles, and animals. '
                               '{} detects the 80 COCO classes, and is used if the selected model fails to load.'.format(fallback_model),
                'choices': self.get_available_models(),
                'value': self.storage.getItem('model') or 'Default',
            },
            {
                'key': 'active_model',
                'title': 'Active Model',
                'readonly': True,
                'value': self.modelName,
            },
        ]

    async def putSetting(self, key: str, value: SettingValue) -> None:
        self.storage.setItem(key, value)
        await self.onDeviceEvent(ScryptedInterface.Settings.value, None)
        self.requestRestart()

    async def discoverRecognitionModels(self) -> None:
        devices = [
            {
                "nativeId": TEXT_RECOGNITION_NATIVE_ID,
                "name": "Rockchip NPU Text Recognition",
                "type": ScryptedDeviceType.API.value,
                "interfaces": [
                    ScryptedInterface.ObjectDetection.value,
                ],
            }
        ]
        if self.cpu in face_recognition_cpus:
            devices.append({
                "nativeId": FACE_RECOGNITION_NATIVE_ID,
                "name": "Rockchip NPU Face Recognition",
                "type": ScryptedDeviceType.Builtin.value,
                "interfaces": [
                    ScryptedInterface.ClusterForkInterface.value,
                    ScryptedInterface.ObjectDetection.value,
                ],
            })
        if self.cpu in clip_embedding_cpus:
            devices.append({
                "nativeId": CLIP_EMBEDDING_NATIVE_ID,
                "name": "Rockchip NPU CLIP Embedding",
                "type": ScryptedDeviceType.Builtin.value,
                "interfaces": [
                    ScryptedInterface.ClusterForkInterface.value,
                    ScryptedInterface.ObjectDetection.value,
                    ScryptedInterface.TextEmbedding.value,
                    ScryptedInterface.ImageEmbedding.value,
                ],
            })
        await scrypted_sdk.deviceManager.onDevicesChanged({
            "devices": devices,
        })

    async def getDevice(self, nativeId: str) -> Any:
        try:
            if nativeId == TEXT_RECOGNITION_NATIVE_ID:
                self.text_recognition = self.text_recognition or TextRecognition(self, nativeId, self.cpu)
                return self.text_recognition
            if nativeId == FACE_RECOGNITION_NATIVE_ID:
                self.face_recognition = self.face_recognition or RKNNFaceRecognition(self, nativeId)
                return self.face_recognition
            if nativeId == CLIP_EMBEDDING_NATIVE_ID:
                if not self.clip_embedding:
                    # transformers is slow to import, so only load it when CLIP is used
                    from .clip_embedding import RKNNClipEmbedding
                    self.clip_embedding = RKNNClipEmbedding(self, nativeId)
                return self.clip_embedding
        except:
            traceback.print_exc()
            raise

    def get_input_details(self) -> Tuple[int]:
        w, h = self.get_input_size()
        return (w, h, 3)

    def get_input_size(self) -> Tuple[int, int]:
        return scrypted_yolov9_size if self.scrypted_yolov9 else IMG_SIZE

    async def detect_once(self, input: Image, settings: Any, src_size, cvss) -> Coroutine[Any, Any, Any]:
        def inference(input_tensor):
            rknn = self.rknn_runtimes[threading.current_thread().name]
            outputs = rknn.inference(inputs=[input_tensor])
            return outputs

        async def predict(input_tensor):
            fut = asyncio.wrap_future(self.executor.submit(inference, input_tensor))
            outputs = await fut
            if self.scrypted_yolov9:
                predictions = parse_yolov9(np.squeeze(outputs[0]))
                return self.create_detection_result(predictions, src_size, cvss)

            boxes, classes, scores = post_process(outputs)

            predictions: List[Prediction] = []
            for i in range(len(classes)):
                #print(CLASSES[classes[i]], scores[i])
                predictions.append(Prediction(
                    classes[i],
                    float(scores[i]),
                    Rectangle(float(boxes[i][0]), float(boxes[i][1]), float(boxes[i][2]), float(boxes[i][3]))
                ))

            return self.create_detection_result(predictions, src_size, cvss)
        # RKNNLite expects NHWC by default
        input_tensor = np.expand_dims(np.asarray(input), axis=0)
        if self.scrypted_yolov9:
            input_tensor = input_tensor.astype(np.float32) / 255.0
        return await predict(input_tensor)
