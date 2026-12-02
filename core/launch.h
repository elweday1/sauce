#ifndef SHELL_CORE_LAUNCH_H
#define SHELL_CORE_LAUNCH_H

#include <stdbool.h>
#include <stddef.h>

bool find_layer_shell_lib(char *out, size_t cap);
void setup_runtime_env(const char *root, int default_blur_radius);
int launch_gjs_bundle(const char *root,
                      const char *rel_bundle,
                      int blur_radius,
                      const char *args_arr_s,
                      const char *env_obj_s,
                      const char *demo_env_obj_s,
                      int extra_argc,
                      char **extra_argv);

#endif /* SHELL_CORE_LAUNCH_H */
