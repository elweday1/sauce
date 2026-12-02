.PHONY: build test install uninstall restart check lint clean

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

restart: build
	./dist/shell restart

clean:
	rm -rf dist
