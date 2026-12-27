use quote::ToTokens;
use std::{env, fs, path::PathBuf};
fn main() {
    let upstream = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap())
        .join("../../third_party/skills-manager/src-tauri/src");
    let package = upstream.join("../../package.json");
    println!("cargo:rerun-if-changed={}", package.display());
    let package: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(package).unwrap()).unwrap();
    println!(
        "cargo:rustc-env=SKILLS_MANAGER_UPSTREAM_VERSION={}",
        package["version"].as_str().unwrap()
    );
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    let mut arms = String::new();
    let mut names = Vec::new();
    for folder in ["core", "commands"] {
        fs::create_dir_all(out.join(folder)).unwrap();
        let mut modules = Vec::new();
        for entry in fs::read_dir(upstream.join(folder)).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                copy_tree(&path, &out.join(folder).join(path.file_name().unwrap()));
                modules.push(format!(
                    "pub mod {};",
                    path.file_name().unwrap().to_str().unwrap()
                ));
                continue;
            }
            if path.extension().and_then(|s| s.to_str()) != Some("rs") {
                continue;
            }
            let module = path.file_stem().unwrap().to_str().unwrap();
            if module == "mod" {
                continue;
            }
            println!("cargo:rerun-if-changed={}", path.display());
            let mut text = fs::read_to_string(&path).unwrap();
            if folder == "commands" {
                for item in syn::parse_file(&text).unwrap().items {
                    if let syn::Item::Fn(f) = item {
                        if !f
                            .attrs
                            .iter()
                            .any(|a| a.path().to_token_stream().to_string() == "tauri :: command")
                        {
                            continue;
                        }
                        let name = f.sig.ident.to_string();
                        if [
                            "app_exit",
                            "restart_app",
                            "hide_to_tray",
                            "update_install_blocker",
                        ]
                        .contains(&name.as_str())
                        {
                            continue;
                        }
                        let mut params = Vec::new();
                        for arg in &f.sig.inputs {
                            let syn::FnArg::Typed(arg) = arg else {
                                panic!("receiver in command")
                            };
                            let syn::Pat::Ident(pat) = &*arg.pat else {
                                panic!("unknown command argument")
                            };
                            let ty = arg.ty.to_token_stream().to_string();
                            if ty.contains("State <") {
                                params.push(if ty.contains("InstallCancelRegistry") {
                                    "runtime::State(&self.cancel)".into()
                                } else if ty.contains("SkillStore") {
                                    "runtime::State(&self.store)".into()
                                } else {
                                    panic!("Unknown upstream state type: {ty}")
                                });
                            } else if ty.contains("AppHandle") {
                                params.push("self.app.clone()".into());
                            } else {
                                let arg = pat.ident.to_string();
                                let mut camel = String::new();
                                let mut upper = false;
                                for c in arg.chars() {
                                    if c == '_' {
                                        upper = true
                                    } else if upper {
                                        camel.push(c.to_ascii_uppercase());
                                        upper = false
                                    } else {
                                        camel.push(c)
                                    }
                                }
                                params.push(format!("argument(&args, \"{camel}\", \"{arg}\")?"));
                            }
                        }
                        let await_ = if f.sig.asyncness.is_some() {
                            ".await"
                        } else {
                            ""
                        };
                        let result = if f
                            .sig
                            .output
                            .to_token_stream()
                            .to_string()
                            .contains("Result <")
                        {
                            ".map_err(|e| e.to_string())?"
                        } else {
                            ""
                        };
                        arms.push_str(&format!("\"{name}\" => serde_json::to_value(commands::{module}::{name}({}){await_}{result}).map_err(|e|e.to_string()),\n",params.join(",")));
                        names.push(name);
                    }
                }
            }
            if module == "settings" && folder == "commands" {
                text = text.replace(
                    "dirs::download_dir()",
                    "Some(crate::host_default_root().join(\"exports\"))",
                );
                let mut parsed = syn::parse_file(&text).unwrap();
                parsed.items.retain(|item|!matches!(item,syn::Item::Fn(f) if ["app_exit","restart_app","hide_to_tray","update_install_blocker"].contains(&f.sig.ident.to_string().as_str())));
                for item in &mut parsed.items {
                    if let syn::Item::Fn(f) = item {
                        f.attrs.retain(|a| {
                            a.path().to_token_stream().to_string() != "tauri :: command"
                        });
                    }
                }
                text = parsed
                    .to_token_stream()
                    .to_string()
                    .replace("tauri ::", "crate::runtime::");
            }
            if module == "central_repo" {
                let mut parsed = syn::parse_file(&text).unwrap();
                for item in &mut parsed.items {
                    if let syn::Item::Fn(f) = item {
                        if f.sig.ident == "config_file_path" {
                            f.block = Box::new(syn::parse_quote!({ crate::host_config_path() }));
                        }
                        if f.sig.ident == "home_base_dir" {
                            f.block = Box::new(syn::parse_quote!({ crate::host_default_root() }));
                        }
                        if f.sig.ident == "default_base_dir" {
                            f.block = Box::new(syn::parse_quote!({ crate::host_default_root() }));
                        }
                    }
                }
                text = parsed.to_token_stream().to_string();
            }
            modules.push(format!("pub mod {module};"));
            fs::write(
                out.join(folder).join(path.file_name().unwrap()),
                text.replace(
                    "\"CARGO_PKG_VERSION\"",
                    "\"SKILLS_MANAGER_UPSTREAM_VERSION\"",
                )
                .replace("#[tauri::command]", "")
                .replace("tauri::", "crate::runtime::"),
            )
            .unwrap();
        }
        fs::write(out.join(folder).join("mod.rs"), modules.join("\n")).unwrap();
    }
    let cli = upstream.join("bin/skills-manager-cli.rs");
    println!("cargo:rerun-if-changed={}", cli.display());
    let cli = fs::read_to_string(cli)
        .unwrap()
        .replace("app_lib::", "agent_canvas_skills_host::").replace("about = \"Shared-core CLI for skills-manager\", version", "about = \"Shared-core CLI for skills-manager\", version = env!(\"SKILLS_MANAGER_UPSTREAM_VERSION\")")
        .replace(
            "fn run(cli: Cli) -> anyhow::Result<()> {",
            "fn run(cli: Cli) -> anyhow::Result<()> { agent_canvas_skills_host::init_cli_root()?;",
        );
    fs::write(out.join("cli.rs"), cli).unwrap();
    fs::write(out.join("dispatch.rs"),format!("impl Host {{ pub async fn invoke(&self, command:&str,args:serde_json::Value)->Result<serde_json::Value,String>{{match command {{{arms}_ => self.native(command,args).await,}}}}}}" )).unwrap();
    fs::write(out.join("commands.json"), serde_list(&names)).unwrap();
}
fn serde_list(names: &[String]) -> String {
    format!(
        "[{}]",
        names
            .iter()
            .map(|s| format!("\"{s}\""))
            .collect::<Vec<_>>()
            .join(",")
    )
}
fn copy_tree(from: &std::path::Path, to: &std::path::Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let p = entry.unwrap().path();
        if p.is_dir() {
            copy_tree(&p, &to.join(p.file_name().unwrap()))
        } else if p.extension().and_then(|s| s.to_str()) == Some("rs") {
            println!("cargo:rerun-if-changed={}", p.display());
            let text = fs::read_to_string(&p).unwrap();
            fs::write(
                to.join(p.file_name().unwrap()),
                text.replace(
                    "\"CARGO_PKG_VERSION\"",
                    "\"SKILLS_MANAGER_UPSTREAM_VERSION\"",
                )
                .replace("tauri::", "crate::runtime::"),
            )
            .unwrap();
        }
    }
}
