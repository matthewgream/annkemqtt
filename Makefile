#
# needs node (>= 22) and npm, and curl (ISAPI's digest auth)
#

TARGET = annkemqtt
HOSTNAME = $(shell hostname)
CFG_SRC := $(if $(wildcard $(TARGET).$(HOSTNAME).cfg),$(TARGET).$(HOSTNAME).cfg,$(TARGET).cfg)

##

all: node_modules
node_modules: package.json package-lock.json
	npm ci --omit=dev --no-audit --no-fund
	touch node_modules
clean:
	rm -rf node_modules
format:
	prettier --write $(TARGET).js $(TOOL).js
lint:
	node --check $(TARGET).js
	node --check $(TOOL).js
test: node_modules
	node $(TARGET).js --config $(CFG_SRC) --debug true
.PHONY: all clean format lint test

##

DEFAULT_DIR = /etc/default
SYSTEMD_DIR = /etc/systemd/system
define install_systemd_service
	-systemctl disable $(2) 2>/dev/null || true
	cp $(1).service $(SYSTEMD_DIR)/$(2).service
	systemctl daemon-reload
	systemctl enable $(2)
	systemctl restart $(2) || echo "Warning: Failed to start $(2)"
endef
install_systemd_service: $(TARGET).service
	$(call install_systemd_service,$(TARGET),$(TARGET))
# root only: the config holds the cameras' login
install_default: $(CFG_SRC)
	@echo "installing config from $(CFG_SRC)"
	install -m 600 $(CFG_SRC) $(DEFAULT_DIR)/$(TARGET)
# its huustool tool: linked where huustool finds the tools (and ./annke.js runs on its own, after npm install)
TOOL = annke
TOOL_DIR = /usr/local/lib/huustool
install_tool: $(TOOL).js
	mkdir -p $(TOOL_DIR)
	ln -sf $(CURDIR)/$(TOOL).js $(TOOL_DIR)/$(TOOL).js
install: node_modules install_default install_systemd_service install_tool
restart:
	systemctl restart $(TARGET)
.PHONY: install install_default install_systemd_service install_tool restart
