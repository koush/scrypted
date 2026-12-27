from rknn import RKNNPlugin
import predict

def create_scrypted_plugin():
    return RKNNPlugin()

async def fork():
    return predict.Fork(RKNNPlugin)
