# Rockchip NPU Object Detection for Scrypted

This plugin adds object detection capabilities to any camera in Scrypted using the NPU accelerator on ARM64 Rockchip CPUs. Functionality has been tested on RK3588S, but should also work on RK3562, RK3576, and RK3588.

Using this plugin in Docker requires Docker to be run with the `--security-opt systempaths=unconfined` flag due to a dependency on the `/proc/device-tree/compatible` file. Additionally, use the Docker flag `--device /dev/dri:/dev/dri` to ensure that the `/dev/dri/renderD129` device is accessible. When using this plugin in a local install, ensure you have installed Rockchip's `librknnrt.so` as `/usr/lib/librknnrt.so`.

## Models

Choose a detection model in the plugin's settings. Only the models available for your CPU are listed.

| Model | CPUs | Detects |
|---|---|---|
| `scrypted_yolov9t_relu_test`, `scrypted_yolov9s_relu_test`, `scrypted_yolov9m_relu_test`, `scrypted_yolov9c_relu_test` | RK3588 | People, vehicles, and animals |
| `yolov6n` | All supported CPUs | The 80 COCO classes, such as `person`, `car`, and `dog` |

The YOLOv9 models are listed from smallest and fastest (t) to largest and slowest (c). `Default` is `scrypted_yolov9s_relu_test` on RK3588, and `yolov6n` on other CPUs.

If the selected model can't be downloaded or loaded, the plugin uses `yolov6n` and prints the reason in the console. The `Active Model` setting shows which model is running.
