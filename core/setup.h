#ifndef SHELL_CORE_SETUP_H
#define SHELL_CORE_SETUP_H

int run_module_setup(const char *manifest_json,
                     const char *root,
                     const char *exe_path,
                     int argc,
                     char **argv);

#endif /* SHELL_CORE_SETUP_H */
