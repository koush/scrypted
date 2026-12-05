#!/bin/bash
echo ######################################
echo "Setting up popular plugins."
echo "Additional will need npm install manually."
echo ######################################

cd $(dirname $0)

git submodule init
git submodule update

for directory in sdk server common packages/client packages/auth-fetch
do
    echo "$directory > npm install"
    pushd $directory
    npm install
    popd
done

pushd sdk
echo "sdk > npm run build"
npm run build
popd

pushd plugins/webrtc/vendor/werift
echo "plugins/webrtc/vendor/werift > npm install"
npm install
popd

pushd plugins/homekit/vendor/HAP-NodeJS
echo "plugins/homekit/vendor/HAP-NodeJS > npm install"
npm install
echo "plugins/homekit/vendor/HAP-NodeJS > npm run build"
npm run build
popd

for directory in rtsp ffmpeg-camera amcrest onvif hikvision reolink unifi-protect webrtc homekit
do
    echo "$directory > npm install"
    pushd plugins/$directory
    npm install
    popd
done
