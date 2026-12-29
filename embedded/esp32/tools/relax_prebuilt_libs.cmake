# The Wi-Fi libraries in FOS_RELAXED_LIBS go to the link as the copies
# relax_prebuilt.py makes. add_prebuilt_library is ESP-IDF's function for a
# library that comes built (tools/cmake/utilities.cmake); CMake keeps a
# function that is defined again under its name with an underscore.
#
# Read through CMAKE_PROJECT_frameos_esp32_INCLUDE and not before project():
# since 5.5.7 ESP-IDF's toolchain file reads utilities.cmake once more, and
# project() loads that file, so a definition made before it is written over.
# That project alone: read twice, the function would call itself.
function(add_prebuilt_library target_name lib_path)
    if(target_name IN_LIST FOS_RELAXED_LIBS)
        get_filename_component(lib_path "${lib_path}" ABSOLUTE BASE_DIR "${CMAKE_CURRENT_LIST_DIR}")
        set(fos_copy "${CMAKE_BINARY_DIR}/fos_relaxed/lib${target_name}.a")
        idf_build_get_property(fos_python PYTHON)
        execute_process(
            COMMAND "${fos_python}" "${FOS_RELAX_PREBUILT}" "${lib_path}" "${fos_copy}"
            RESULT_VARIABLE fos_relaxed)
        if(NOT fos_relaxed EQUAL 0)
            message(FATAL_ERROR "tools/relax_prebuilt.py failed on ${lib_path}")
        endif()
        set_property(GLOBAL APPEND PROPERTY FOS_RELAXED "${target_name}")
        set(lib_path "${fos_copy}")
    endif()
    _add_prebuilt_library(${target_name} "${lib_path}" ${ARGN})
endfunction()
