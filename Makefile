PREFIX  ?= /usr
DESTDIR ?=
LIBDIR  := $(DESTDIR)$(PREFIX)/lib/sauce
BINDIR  := $(DESTDIR)$(PREFIX)/bin
SHAREDIR := $(DESTDIR)$(PREFIX)/share/sauce
UNITDIR := $(DESTDIR)$(PREFIX)/lib/systemd/user
LICDIR  := $(DESTDIR)$(PREFIX)/share/licenses/sauce

.PHONY: build test install uninstall install-system uninstall-system restart check lint clean

build:
	node tools/cli.mjs build

test:
	npm test

lint:
	node tools/cli.mjs check --only eslint,css,shell

check:
	node tools/cli.mjs check --all

install:
	node tools/cli.mjs install

uninstall:
	node tools/cli.mjs uninstall

install-system:
	@test -x dist/sauce || { echo "dist/sauce missing — run 'make build' first." >&2; exit 1; }
	install -dm755 \
		"$(LIBDIR)/bin" \
		"$(LIBDIR)/dist/native" \
		"$(LIBDIR)/dist/chunks" \
		"$(LIBDIR)/assets" \
		"$(BINDIR)" \
		"$(UNITDIR)" \
		"$(SHAREDIR)/compositors" \
		"$(SHAREDIR)/presets" \
		"$(LICDIR)"
	install -m755 dist/sauce "$(LIBDIR)/bin/sauce"
	ln -sf "$(PREFIX)/lib/sauce/bin/sauce" "$(BINDIR)/sauce"
	for js in dist/*.js; do \
		[ -f "$$js" ] && install -m644 "$$js" "$(LIBDIR)/$$js"; \
	done
	[ -f dist/manifest.json ] && install -m644 dist/manifest.json "$(LIBDIR)/dist/manifest.json"
	if [ -d dist/chunks ]; then \
		cp -rL --no-preserve=ownership,mode dist/chunks/. "$(LIBDIR)/dist/chunks/"; \
	fi
	for bin in dist/native/*; do \
		[ -f "$$bin" ] && install -m755 "$$bin" "$(LIBDIR)/$$bin"; \
	done
	if [ -d dist/modules ]; then \
		install -dm755 "$(LIBDIR)/dist/modules"; \
		cp -rL --no-preserve=ownership,mode dist/modules/. "$(LIBDIR)/dist/modules/"; \
	fi
	if [ -d assets ]; then \
		cp -rL --no-preserve=ownership,mode assets/. "$(LIBDIR)/assets/"; \
	fi
	sed 's|%h/.local/bin/sauce|$(PREFIX)/bin/sauce|' systemd/sauce.service > "$(UNITDIR)/sauce.service"
	chmod 644 "$(UNITDIR)/sauce.service"
	if [ -f systemd/sauce-lock.service ]; then \
		sed 's|%h/.local/bin/sauce|$(PREFIX)/bin/sauce|' systemd/sauce-lock.service > "$(UNITDIR)/sauce-lock.service"; \
		chmod 644 "$(UNITDIR)/sauce-lock.service"; \
	fi
	if [ -d compositors ]; then \
		cp -rL --no-preserve=ownership,mode compositors/. "$(SHAREDIR)/compositors/"; \
	fi
	cp -rL --no-preserve=ownership,mode presets/*.json "$(SHAREDIR)/presets/"
	[ -f LICENSE ] && install -m644 LICENSE "$(LICDIR)/LICENSE"
	[ -f THIRD_PARTY_LICENSES.md ] && install -m644 THIRD_PARTY_LICENSES.md "$(LICDIR)/THIRD_PARTY_LICENSES.md"

uninstall-system:
	rm -f "$(BINDIR)/sauce" "$(UNITDIR)/sauce.service" "$(UNITDIR)/sauce-lock.service"
	rm -rf "$(LIBDIR)" "$(SHAREDIR)" "$(LICDIR)"

restart: build
	./dist/sauce restart

clean:
	rm -rf dist
