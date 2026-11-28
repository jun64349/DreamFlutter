cmake_minimum_required(VERSION 3.14)
project(runner LANGUAGES CXX)

# Define the application target. To change its name, change BINARY_NAME in the
# top-level CMakeLists.txt, not the value here, or `flutter run` will no longer
# work.
#
# Any new source files that you add to the application should be added here.
add_executable(${BINARY_NAME} WIN32
  "data_location.cpp"
  "flutter_window.cpp"
  "main.cpp"
  "single_instance.cpp"
  "update_bridge.cpp"
  "utils.cpp"
  "win32_window.cpp"
  "${FLUTTER_MANAGED_DIR}/generated_plugin_registrant.cc"
  "Runner.rc"
  "runner.exe.manifest"
)

# Apply the standard set of build settings. This can be removed for applications
# that need different build settings.
apply_standard_settings(${BINARY_NAME})

# Add preprocessor definitions for the build version.
target_compile_definitions(${BINARY_NAME} PRIVATE "FLUTTER_VERSION=\"${FLUTTER_VERSION}\"")
target_compile_definitions(${BINARY_NAME} PRIVATE "FLUTTER_VERSION_MAJOR=${FLUTTER_VERSION_MAJOR}")
target_compile_definitions(${BINARY_NAME} PRIVATE "FLUTTER_VERSION_MINOR=${FLUTTER_VERSION_MINOR}")
target_compile_definitions(${BINARY_NAME} PRIVATE "FLUTTER_VERSION_PATCH=${FLUTTER_VERSION_PATCH}")
target_compile_definitions(${BINARY_NAME} PRIVATE "FLUTTER_VERSION_BUILD=${FLUTTER_VERSION_BUILD}")

# Disable Windows macros that collide with C++ standard library functions.
target_compile_definitions(${BINARY_NAME} PRIVATE "NOMINMAX")

# Add dependency libraries and include directories. Add any application-specific
# dependencies here.
target_link_libraries(${BINARY_NAME} PRIVATE flutter flutter_wrapper_app)
target_link_libraries(${BINARY_NAME} PRIVATE "dwmapi.lib")
target_include_directories(${BINARY_NAME} PRIVATE "${CMAKE_SOURCE_DIR}")

# Run the Flutter tool portions of the build. This must not be removed.
add_dependencies(${BINARY_NAME} flutter_assemble)

# Optional packaging SDK, supplied from an isolated build-tool directory.
if(DEFINED ENV{DREAMFLUTTER_VELOPACK_SDK})
  set(DF_VELOPACK "$ENV{DREAMFLUTTER_VELOPACK_SDK}")
  target_compile_definitions(${BINARY_NAME} PRIVATE DREAMFLUTTER_VELOPACK)
  target_include_directories(${BINARY_NAME} PRIVATE "${DF_VELOPACK}/include")
  target_sources(${BINARY_NAME} PRIVATE "uninstall_entry.cpp")
  set_source_files_properties("uninstall_entry.cpp" PROPERTIES COMPILE_OPTIONS /utf-8)
  target_link_libraries(${BINARY_NAME} PRIVATE "${DF_VELOPACK}/lib/velopack_libc_win_x64_msvc.dll.lib" advapi32 ole32 shell32)
  add_executable(dreamflutter_uninstall WIN32 "uninstall_main.cpp" "uninstall_entry.cpp" "data_location.cpp")
  target_compile_features(dreamflutter_uninstall PRIVATE cxx_std_17)
  target_compile_definitions(dreamflutter_uninstall PRIVATE NOMINMAX)
  target_compile_options(dreamflutter_uninstall PRIVATE /utf-8 /EHsc /W4)
  set_property(TARGET dreamflutter_uninstall PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded")
  target_link_libraries(dreamflutter_uninstall PRIVATE advapi32 comctl32 ole32 shell32 user32)
  install(TARGETS dreamflutter_uninstall RUNTIME DESTINATION "$<TARGET_FILE_DIR:${BINARY_NAME}>" COMPONENT Runtime)
  add_executable(dreamflutter_update "velopack_helper.cpp")
  target_compile_features(dreamflutter_update PRIVATE cxx_std_17)
  target_compile_definitions(dreamflutter_update PRIVATE NOMINMAX)
  target_include_directories(dreamflutter_update PRIVATE "${DF_VELOPACK}/include")
  target_link_libraries(dreamflutter_update PRIVATE "${DF_VELOPACK}/lib/velopack_libc_win_x64_msvc.dll.lib" advapi32)
  install(TARGETS dreamflutter_update RUNTIME DESTINATION "$<TARGET_FILE_DIR:${BINARY_NAME}>" COMPONENT Runtime)
  install(FILES "${DF_VELOPACK}/lib/velopack_libc_win_x64_msvc.dll" DESTINATION "$<TARGET_FILE_DIR:${BINARY_NAME}>" RENAME "velopack_libc.dll" COMPONENT Runtime)
endif()
