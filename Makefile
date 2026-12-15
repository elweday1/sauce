PREFIX   ?= /usr
DESTDIR  ?=
LIBDIR   := $(DESTDIR)$(PREFIX)/lib/sauce
BINDIR   := $(DESTDIR)$(PREFIX)/bin
SHAREDIR := $(DESTDIR)$(PREFIX)/share/sauce
UNITDIR  := $(DESTDIR)$(PREFIX)/lib/systemd/user
SESSDIR  := $(DESTDIR)$(PREFIX)/share/wayland-sessions
LICDIR   := $(DESTDIR)$(PREFIX)/share/licenses/sauce

.PHONY: build test install uninstall install-core install-modules install-system uninstall-system restart check lint clean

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

install-core:
	@test -x dist/sauce || { echo "dist/sauce missing — run 'make build' first." >&2; exit 1; }
	install -dm755 \
		"$(LIBDIR)/bin" \
		"$(LIBDIR)/dist/chunks" \
		"$(LIBDIR)/assets" \
		"$(BINDIR)" \
		"$(UNITDIR)" \
		"$(SHAREDIR)/presets" \
		"$(SESSDIR)" \
		"$(LICDIR)"
	install -m755 dist/sauce "$(LIBDIR)/bin/sauce"
	ln -sf "$(PREFIX)/lib/sauce/bin/sauce" "$(BINDIR)/sauce"
	if [ -f packaging/sauce-session ]; then \
		install -m755 packaging/sauce-session "$(BINDIR)/sauce-session"; \
	fi
	for js in dist/*.js; do \
		[ -f "$$js" ] && install -m644 "$$js" "$(LIBDIR)/$$js"; \
	done
	[ -f dist/manifest.json ] && install -m644 dist/manifest.json "$(LIBDIR)/dist/manifest.json"
	if [ -d dist/chunks ]; then \
		cp -rL --no-preserve=ownership,mode dist/chunks/. "$(LIBDIR)/dist/chunks/"; \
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
	cp -rL --no-preserve=ownership,mode presets/*.json "$(SHAREDIR)/presets/"
	if [ -d packaging/wayland-sessions ]; then \
		for dt in packaging/wayland-sessions/*.desktop; do \
			[ -f "$$dt" ] && sed "s|/usr/bin/sauce-session|$(PREFIX)/bin/sauce-session|g" "$$dt" > "$(SESSDIR)/$$(basename "$$dt")" && chmod 644 "$(SESSDIR)/$$(basename "$$dt")"; \
		done; \
	fi
	[ -f LICENSE ] && install -m644 LICENSE "$(LICDIR)/LICENSE"
	[ -f THIRD_PARTY_LICENSES.md ] && install -m644 THIRD_PARTY_LICENSES.md "$(LICDIR)/THIRD_PARTY_LICENSES.md"

install-modules:
	@test -d dist/modules || { echo "dist/modules missing — run 'make build' first." >&2; exit 1; }
	install -dm755 \
		"$(LIBDIR)/dist/native" \
		"$(SHAREDIR)/modules" \
		"$(SHAREDIR)/compositors"
	cp -rL --no-preserve=ownership,mode dist/modules/. "$(SHAREDIR)/modules/"
	if [ -d dist/native ]; then \
		for bin in dist/native/*; do \
			[ -f "$$bin" ] && install -m755 "$$bin" "$(LIBDIR)/dist/native/$$(basename "$$bin")"; \
		done; \
	fi
	if [ -d compositors ]; then \
		cp -rL --no-preserve=ownership,mode compositors/. "$(SHAREDIR)/compositors/"; \
	fi

install-system: install-core install-modules

uninstall-system:
	rm -f "$(BINDIR)/sauce" "$(BINDIR)/sauce-session" "$(UNITDIR)/sauce.service" "$(UNITDIR)/sauce-lock.service"
	rm -f "$(SESSDIR)/sauce-niri.desktop" "$(SESSDIR)/sauce-hyprland.desktop" "$(SESSDIR)/sauce-strata.desktop"
	rm -rf "$(LIBDIR)" "$(SHAREDIR)" "$(LICDIR)"

restart: build
	./dist/sauce restart

clean:
	rm -rf dist
