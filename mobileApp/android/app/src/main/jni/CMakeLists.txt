cmake_minimum_required(VERSION 3.13)

project(appmodules)

include(${REACT_ANDROID_DIR}/cmake-utils/ReactNative-application.cmake)

add_library(wavejam_aaudio SHARED
    ${CMAKE_CURRENT_SOURCE_DIR}/wavejam/WaveJamAAudio.cpp
)

target_compile_features(wavejam_aaudio PRIVATE cxx_std_17)
target_link_libraries(wavejam_aaudio dl)
