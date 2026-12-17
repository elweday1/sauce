CC      ?= cc
PKG_VERSION := $(strip $(shell sed -n 's/.*"version":[[:space:]]*"\([^"]*\)".*/\1/p' ../package.json 2>/dev/null | head -n1))
VERSION ?= $(if $(PKG_VERSION),$(PKG_VERSION),0.3.0)
CFLAGS  ?= -O2 -Wall -Wextra -Werror -std=c11 -D_POSIX_C_SOURCE=200809L
LDFLAGS ?=

TARGET  := ../dist/sauce
OBJ_DIR := ../dist/obj/core

SRCS    := common.c json.c manifest.c ipc.c launch.c setup.c main.c
HDRS    := common.h json.h manifest.h ipc.h launch.h setup.h
OBJS    := $(addprefix $(OBJ_DIR)/,$(SRCS:.c=.o))

.PHONY: all clean

all: $(TARGET)

$(TARGET): $(OBJS) | ../dist
	$(CC) $(CFLAGS) -DSAUCE_VERSION=\"$(VERSION)\" -o $@ $(OBJS) $(LDFLAGS)

$(OBJ_DIR)/%.o: %.c $(HDRS) | $(OBJ_DIR)
	$(CC) $(CFLAGS) -DSAUCE_VERSION=\"$(VERSION)\" -c -o $@ $<

../dist $(OBJ_DIR):
	mkdir -p $@

clean:
	rm -rf $(OBJ_DIR) $(TARGET)
