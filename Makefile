.PHONY: build test install restart visual-check clean

build:
	npm run build

test:
	npm test

install: build
	./scripts/install.sh

restart: build
	systemctl --user restart shell.service

visual-check:
	node scripts/visual-check.mjs

clean:
	rm -rf dist
