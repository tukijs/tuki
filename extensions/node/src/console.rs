use tuki_core::extension;

extension! {
    name = "node-console",
    dependencies = ["node", "console"],
    modules = {
        tuki {
            Private "node-console/bootstrap" => ts("internal/console_bootstrap.ts"),
        }
    },
    bootstrap = ["tuki:node-console/bootstrap"],
}
