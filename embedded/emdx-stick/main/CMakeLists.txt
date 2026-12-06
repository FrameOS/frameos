idf_component_register(SRCS "main.c" "disk.c" "draw.c" "pics.c"
                       INCLUDE_DIRS "."
                       PRIV_REQUIRES espcoredump esp_wifi esp_netif esp_event nvs_flash esp_http_server
                                     esp_partition app_update spiffs esp_timer usb)

# TinyUSB reads its configuration from tusb_config.h, which is ours.
idf_component_get_property(tusb_lib espressif__tinyusb COMPONENT_LIB)
target_include_directories(${tusb_lib} PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/tusb")
