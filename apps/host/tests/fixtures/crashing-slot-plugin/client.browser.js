window.__ModuleLoader__.load({
  id: "@apsis-test/crashing-slot-plugin",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    var React = require("react");

    exports.name = "@apsis-test/crashing-slot-plugin";
    exports.inject = ["slots"];
    exports.apply = function apply(ctx) {
      ctx.slots.inject("shell.bottom", function () {
        return ctx.slots.register(
          { name: "shell.bottom", id: "apsis-test-crash-probe" },
          function CrashingBottomSlot() {
            var win = typeof window !== "undefined" ? window : null;
            if (win && win.__APSIS_TEST_SHOULD_CRASH__ !== false) {
              win.__APSIS_TEST_CRASH_COUNT__ = (win.__APSIS_TEST_CRASH_COUNT__ || 0) + 1;
              throw new Error("Simulated test plugin crash in shell.bottom");
            }
            return React.createElement(
              "div",
              { "data-apsis-test-recovered": "true" },
              "Recovered bottom slot"
            );
          }
        );
      });
    };
    exports.default = {
      name: exports.name,
      inject: exports.inject,
      apply: exports.apply,
    };
    return module.exports;
  },
});
