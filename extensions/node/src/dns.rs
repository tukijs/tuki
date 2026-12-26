//! Node DNS extension: OS lookup and independent network DNS resolvers.
mod platform;
mod wire;
use serde_json::{Value as Json, json};
use std::net::IpAddr;
use tokio::sync::watch;
use tuki_core::{
    extension, op, ops,
    values::{Ctx, Error, IntoJs, NativeObject, Promise, Result, Value},
};

fn outcome(value: std::result::Result<Json, &'static str>) -> String {
    match value {
        Ok(value) => json!([null, value]).to_string(),
        Err(code) => json!([code, null]).to_string(),
    }
}

#[op]
fn dns_constants() -> Vec<i32> {
    vec![platform::ADDRCONFIG, platform::V4MAPPED, platform::ALL]
}
#[op]
fn dns_servers() -> Vec<String> {
    platform::servers()
}
#[op]
fn dns_normalize_server(value: String) -> Option<String> {
    wire::server(&value).map(wire::format_server)
}
#[op]
fn dns_ip_family(value: String) -> u32 {
    match value.parse::<IpAddr>() {
        Ok(IpAddr::V4(_)) => 4,
        Ok(IpAddr::V6(_)) => 6,
        Err(_) => 0,
    }
}
#[op(permissions(net(host)))]
fn dns_lookup<'js>(ctx: Ctx<'js>, host: String, family: u32, hints: i32) -> Result<Promise<'js>> {
    ops::spawn(ctx, async move {
        let result = tokio::task::spawn_blocking(move || {
            let name = if host.is_ascii() {
                host
            } else {
                idna::domain_to_ascii(&host).map_err(|_| "ENOTFOUND")?
            };
            platform::lookup(name, family, hints)
        })
        .await;
        Ok::<_, String>(outcome(match result {
            Ok(Ok(addresses)) => Ok(json!(addresses)),
            Ok(Err(code)) => Err(code),
            Err(_) => Err("EAI_FAIL"),
        }))
    })
}
#[op]
fn dns_lookup_service<'js>(ctx: Ctx<'js>, address: String, port: u32) -> Result<Promise<'js>> {
    let ip = address
        .parse::<IpAddr>()
        .map_err(|_| Error::type_error("Invalid IP address"))?;
    let port = u16::try_from(port).map_err(|_| Error::range_error("Invalid port"))?;
    tuki_core::permissions::check_net(ctx, &address, port, "dns_lookup_service")?;
    ops::spawn(ctx, async move {
        let result = tokio::task::spawn_blocking(move || platform::lookup_service(ip, port)).await;
        Ok::<_, String>(outcome(match result {
            Ok(Ok(value)) => Ok(json!(value)),
            Ok(Err(code)) => Err(code),
            Err(_) => Err("EAI_FAIL"),
        }))
    })
}
#[op]
fn dns_reverse_name(value: String) -> Option<String> {
    value.parse::<IpAddr>().ok().map(wire::reverse_name)
}

struct Query(watch::Sender<bool>);
impl Drop for Query {
    fn drop(&mut self) {
        self.0.send_replace(true);
    }
}
#[allow(clippy::too_many_arguments)] // Mirrors the private JavaScript call.
#[op]
fn dns_query<'js>(
    ctx: Ctx<'js>,
    host: String,
    rrtype: String,
    servers: Vec<String>,
    local4: String,
    local6: String,
    timeout: u32,
    tries: u32,
    max_timeout: u32,
) -> Result<Value<'js>> {
    let kind = wire::rrtype(&rrtype).ok_or_else(|| Error::type_error("Invalid record type"))?;
    let servers = servers
        .iter()
        .map(|s| wire::server(s).ok_or_else(|| Error::type_error("Invalid DNS server")))
        .collect::<Result<Vec<_>>>()?;
    tuki_core::permissions::check_resource(
        ctx,
        tuki_core::permissions::PermissionKind::Net,
        &host,
        "dns_query",
    )?;
    for server in &servers {
        tuki_core::permissions::check_net(
            ctx,
            &server.ip().to_string(),
            server.port(),
            "dns_query",
        )?;
    }
    let local4 = local4.parse::<IpAddr>().ok();
    let local6 = local6.parse::<IpAddr>().ok();
    let (tx, mut rx) = watch::channel(false);
    let promise = ops::spawn(ctx, async move {
        let result = if *rx.borrow() {
            Err("ECANCELLED")
        } else {
            tokio::select! {
                biased;
                _=rx.changed()=>Err("ECANCELLED"),
                result=wire::query(host,kind,servers,local4,local6,timeout,tries,max_timeout)=>result,
            }
        };
        Ok::<_, String>(outcome(result.map(|v| json!(v))))
    })?;
    let handle = NativeObject::new(ctx, Query(tx))?;
    vec![handle.into_js(ctx)?, promise.into_js(ctx)?].into_js(ctx)
}
#[op]
fn dns_cancel(handle: NativeObject<'_, Query>) -> Result<()> {
    handle.borrow()?.0.send_replace(true);
    Ok(())
}

#[op]
fn dns_prefetch(ctx: Ctx<'_>, host: String, port: u32) -> Result<()> {
    let cache = tuki_core::dns_cache::cache(ctx)?;
    let port = u16::try_from(port).map_err(|_| Error::range_error("Invalid port"))?;
    let _ = ops::spawn_tracked(
        ctx,
        async move {
            let _ = cache.resolve(&host, port).await;
            Ok::<(), String>(())
        },
        false,
    )?;
    Ok(())
}
#[op]
fn dns_cache_stats(ctx: Ctx<'_>) -> Result<Vec<u64>> {
    let s = tuki_core::dns_cache::cache(ctx)?.stats();
    Ok(vec![
        s.completed,
        s.inflight,
        s.misses,
        s.size as u64,
        s.errors,
        s.total,
    ])
}

extension! {
    name = "node-dns",
    dependencies = ["node"],
    ops = [dns_constants,dns_servers,dns_normalize_server,dns_ip_family,dns_lookup,dns_lookup_service,
        dns_reverse_name,dns_query,dns_cancel,dns_prefetch,dns_cache_stats],
    modules = {
        tuki {
            Private "node-dns/core" => ts("dns/core.ts"),
        }
        node {
            "dns" => ts("dns/mod.ts"),
            "dns/promises" => ts("dns/promises.ts"),
            Strict "dns/tuki" => ts("dns/tuki.ts"),
        }
    },
}
