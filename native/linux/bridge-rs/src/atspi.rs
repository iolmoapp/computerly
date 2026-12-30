//! Minimal, dependency-light AT-SPI2 client built on zbus.
//!
//! Linux desktop accessibility is intentionally used in preference to global
//! pointer/keyboard injection: Action and EditableText calls are delivered to
//! applications in the background and do not steal focus.

use std::collections::{HashMap, HashSet, VecDeque};

use serde_json::{json, Value};
use zbus::zvariant::OwnedObjectPath;
use zbus::{Connection, Proxy};

use crate::{ErrorCode, ProtocolError};

const DBUS_DESTINATION: &str = "org.freedesktop.DBus";
const DBUS_ROOT: &str = "/org/freedesktop/DBus";
const DBUS_INTERFACE: &str = "org.freedesktop.DBus";
const REGISTRY_DESTINATION: &str = "org.a11y.atspi.Registry";
const REGISTRY_ROOT: &str = "/org/a11y/atspi/accessible/root";
const ACCESSIBLE: &str = "org.a11y.atspi.Accessible";
const CACHE: &str = "org.a11y.atspi.Cache";
const CACHE_PATH: &str = "/org/a11y/atspi/cache";
const COMPONENT: &str = "org.a11y.atspi.Component";
const ACTION: &str = "org.a11y.atspi.Action";
const MAX_ATSPI_ACTIONS: usize = 64;
const EDITABLE_TEXT: &str = "org.a11y.atspi.EditableText";
const TEXT: &str = "org.a11y.atspi.Text";
const ATSPI_ENRICH_CONCURRENCY: usize = 16;

// AT-SPI2 StateType bit indices (from atspi-constants.h).
const ATSPI_STATE_DEFUNCT: usize = 6;
const ATSPI_STATE_FOCUSABLE: usize = 11;
const ATSPI_STATE_FOCUSED: usize = 12;
const ATSPI_STATE_SHOWING: usize = 26;
const ATSPI_STATE_VISIBLE: usize = 30;

type RawCacheItemModern = (
    (String, OwnedObjectPath),
    (String, OwnedObjectPath),
    (String, OwnedObjectPath),
    i32,
    i32,
    Vec<String>,
    String,
    u32,
    String,
    Vec<u32>,
);

type RawCacheItemLegacy = (
    (String, OwnedObjectPath),
    (String, OwnedObjectPath),
    (String, OwnedObjectPath),
    Vec<(String, OwnedObjectPath)>,
    Vec<String>,
    String,
    u32,
    String,
    Vec<u32>,
);

#[derive(Debug, Clone)]
struct CachedAtspiEntry {
    accessible: AccessibleRef,
    parent: Option<AccessibleRef>,
    index_in_parent: i32,
    interfaces: HashSet<String>,
    name: String,
    role: String,
    description: String,
    states: Vec<u32>,
}

fn has_state(states: &[u32], bit: usize) -> bool {
    let word = bit / 32;
    let offset = bit % 32;
    states
        .get(word)
        .map(|mask| (mask & (1u32 << offset)) != 0)
        .unwrap_or(false)
}

/// Map standard AT-SPI2 Role numeric IDs (atspi-constants.h) to role names.
fn atspi_role_name(role_id: u32) -> &'static str {
    match role_id {
        1 => "accelerator label",
        2 => "alert",
        6 => "canvas",
        7 => "check box",
        8 => "check menu item",
        11 => "combo box",
        14 => "dialog",
        16 => "drawing area",
        18 => "filler",
        20 => "frame",
        23 => "icon",
        24 => "internal frame",
        25 => "label",
        27 => "list",
        28 => "list item",
        29 => "menu",
        30 => "menu bar",
        31 => "menu item",
        33 => "page tab",
        34 => "page tab list",
        35 => "panel",
        36 => "password text",
        37 => "popup menu",
        38 => "progress bar",
        39 => "push button",
        40 => "radio button",
        41 => "radio menu item",
        42 => "root pane",
        44 => "scroll bar",
        45 => "scroll pane",
        46 => "separator",
        47 => "slider",
        48 => "spin button",
        49 => "split pane",
        50 => "status bar",
        51 => "table",
        52 => "table cell",
        53 => "table column header",
        54 => "table row header",
        56 => "terminal",
        57 => "text",
        58 => "toggle button",
        59 => "tool bar",
        60 => "tool tip",
        61 => "tree",
        62 => "tree table",
        65 => "viewport",
        66 => "window",
        73 => "application",
        74 => "autocomplete",
        77 => "document frame",
        80 => "document web",
        81 => "document email",
        83 => "heading",
        84 => "page",
        85 => "section",
        87 => "form",
        88 => "link",
        89 => "input method window",
        90 => "table row",
        91 => "tree item",
        92 => "document spreadsheet",
        93 => "document presentation",
        94 => "document text",
        101 => "entry",
        106 => "article",
        110 => "landmark",
        114 => "static",
        125 => "switch",
        _ => "unknown",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AccessibleRef {
    pub destination: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone)]
pub struct RootSnapshot {
    pub accessible: AccessibleRef,
    pub pid: u64,
    pub name: String,
    pub app_name: String,
    pub role: String,
    pub frame: Option<Rect>,
    pub x11_window: Option<u32>,
    pub is_focused: bool,
    pub is_minimized: bool,
    pub z_order: Option<usize>,
}

#[derive(Debug, Clone)]
pub struct NodeSnapshot {
    pub reference: String,
    pub accessible: AccessibleRef,
    pub parent: Option<AccessibleRef>,
    pub name: String,
    pub role: String,
    pub description: String,
    pub value: String,
    pub interfaces: HashSet<String>,
    pub bounds: Option<Rect>,
    pub is_secure: bool,
    pub focused: bool,
    pub can_focus: bool,
    pub offscreen: bool,
    pub depth: usize,
}

impl NodeSnapshot {
    #[cfg(test)]
    pub(crate) fn minimal(accessible: AccessibleRef) -> Self {
        Self {
            reference: String::new(),
            accessible,
            parent: None,
            name: String::new(),
            role: String::new(),
            description: String::new(),
            value: String::new(),
            interfaces: HashSet::new(),
            bounds: None,
            is_secure: false,
            focused: false,
            can_focus: false,
            offscreen: false,
            depth: 0,
        }
    }

    pub fn searchable_text(&self) -> String {
        format!("{} {} {}", self.name, self.description, self.value).to_lowercase()
    }
}

#[derive(Clone)]
pub struct AtspiClient {
    connection: Connection,
}

impl AtspiClient {
    pub async fn connect() -> Result<Self, ProtocolError> {
        let session = Connection::session().await.map_err(unavailable)?;
        let bus = Proxy::new(&session, "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus")
            .await
            .map_err(unavailable)?;
        let address: String = bus.call("GetAddress", &()).await.map_err(unavailable)?;
        let connection = zbus::connection::Builder::address(address.as_str())
            .map_err(unavailable)?
            .build()
            .await
            .map_err(unavailable)?;
        Ok(Self { connection })
    }

    pub async fn available() -> bool {
        Self::connect().await.is_ok()
    }

    async fn proxy<'a>(
        &'a self,
        accessible: &'a AccessibleRef,
        interface: &'a str,
    ) -> Result<Proxy<'a>, ProtocolError> {
        Proxy::new(
            &self.connection,
            accessible.destination.as_str(),
            accessible.path.as_str(),
            interface,
        )
        .await
        .map_err(atspi_error)
    }

    async fn children(
        &self,
        accessible: &AccessibleRef,
    ) -> Result<Vec<AccessibleRef>, ProtocolError> {
        let proxy = self.proxy(accessible, ACCESSIBLE).await?;
        let children: Vec<(String, OwnedObjectPath)> =
            proxy.call("GetChildren", &()).await.map_err(atspi_error)?;
        Ok(children
            .into_iter()
            .filter(|(destination, path)| !destination.is_empty() && path.as_str() != "/")
            .map(|(destination, path)| AccessibleRef {
                destination,
                path: path.to_string(),
            })
            .collect())
    }

    async fn string_property(&self, accessible: &AccessibleRef, property: &str) -> String {
        match self.proxy(accessible, ACCESSIBLE).await {
            Ok(proxy) => proxy.get_property(property).await.unwrap_or_default(),
            Err(_) => String::new(),
        }
    }

    async fn role(&self, accessible: &AccessibleRef) -> String {
        match self.proxy(accessible, ACCESSIBLE).await {
            Ok(proxy) => proxy.call("GetRoleName", &()).await.unwrap_or_default(),
            Err(_) => String::new(),
        }
    }

    async fn interfaces(&self, accessible: &AccessibleRef) -> HashSet<String> {
        match self.proxy(accessible, ACCESSIBLE).await {
            Ok(proxy) => proxy
                .call::<_, _, Vec<String>>("GetInterfaces", &())
                .await
                .unwrap_or_default()
                .into_iter()
                .collect(),
            Err(_) => HashSet::new(),
        }
    }

    async fn bounds(&self, accessible: &AccessibleRef) -> Option<Rect> {
        let proxy = self.proxy(accessible, COMPONENT).await.ok()?;
        let (x, y, width, height): (i32, i32, i32, i32) =
            proxy.call("GetExtents", &(0u32)).await.ok()?;
        (width > 0 && height > 0).then_some(Rect {
            x,
            y,
            width,
            height,
        })
    }

    async fn application_pid(&self, accessible: &AccessibleRef) -> u64 {
        let application_id = match self.proxy(accessible, "org.a11y.atspi.Application").await {
            Ok(proxy) => proxy.get_property::<i32>("Id").await.unwrap_or(0),
            Err(_) => 0,
        };
        if let Some(pid) = positive_application_pid(application_id) {
            return pid;
        }
        let Ok(bus) = Proxy::new(
            &self.connection,
            DBUS_DESTINATION,
            DBUS_ROOT,
            DBUS_INTERFACE,
        )
        .await
        else {
            return 0;
        };
        let connection_pid: Option<u32> = bus
            .call(
                "GetConnectionUnixProcessID",
                &(accessible.destination.as_str()),
            )
            .await
            .ok();
        fallback_application_pid(application_id, connection_pid)
    }

    pub async fn list_roots(
        &self,
        filter_pid: Option<u64>,
    ) -> Result<Vec<RootSnapshot>, ProtocolError> {
        let registry = AccessibleRef {
            destination: REGISTRY_DESTINATION.to_owned(),
            path: REGISTRY_ROOT.to_owned(),
        };
        let applications = self.children(&registry).await?;
        let mut roots = Vec::new();
        for app in applications {
            let pid = self.application_pid(&app).await;
            if filter_pid.is_some_and(|wanted| wanted != pid) {
                continue;
            }
            let app_name = self.string_property(&app, "Name").await;
            let windows = self.children(&app).await.unwrap_or_default();
            for window in windows {
                let role = self.role(&window).await;
                let name = self.string_property(&window, "Name").await;
                roots.push(RootSnapshot {
                    frame: self.bounds(&window).await,
                    accessible: window,
                    pid,
                    name: if name.is_empty() {
                        app_name.clone()
                    } else {
                        name
                    },
                    app_name: app_name.clone(),
                    role,
                    x11_window: None,
                    is_focused: false,
                    is_minimized: false,
                    z_order: None,
                });
            }
        }
        Ok(roots)
    }

    pub async fn snapshot(
        &self,
        root: &RootSnapshot,
        max_nodes: usize,
        max_depth: usize,
    ) -> Result<Vec<NodeSnapshot>, ProtocolError> {
        self.snapshot_from(&root.accessible, max_nodes, max_depth)
            .await
    }

    async fn states(&self, accessible: &AccessibleRef) -> Vec<u32> {
        match self.proxy(accessible, ACCESSIBLE).await {
            Ok(proxy) => proxy
                .call::<_, _, Vec<u32>>("GetState", &())
                .await
                .unwrap_or_default(),
            Err(_) => Vec::new(),
        }
    }

    /// Bulk-fetch the application's AT-SPI2 cache via `org.a11y.atspi.Cache.GetItems`
    /// (the same single-IPC fast path used by Orca). Supports both modern
    /// `a((so)(so)(so)iiassusau)` and legacy `a((so)(so)(so)a(so)assusau)` toolkits.
    async fn fetch_app_cache(&self, destination: &str) -> Option<Vec<CachedAtspiEntry>> {
        let proxy = Proxy::new(&self.connection, destination, CACHE_PATH, CACHE)
            .await
            .ok()?;
        let reply = proxy.call_method("GetItems", &()).await.ok()?;
        let body = reply.body();
        if let Ok(modern) = body.deserialize::<Vec<RawCacheItemModern>>() {
            return Some(
                modern
                    .into_iter()
                    .filter(|((dest, path), ..)| !dest.is_empty() && path.as_str() != "/")
                    .map(
                        |(
                            (dest, path),
                            _app,
                            (p_dest, p_path),
                            index_in_parent,
                            _child_count,
                            ifaces,
                            name,
                            role_id,
                            description,
                            states,
                        )| {
                            let parent = (!p_dest.is_empty() && p_path.as_str() != "/").then(|| {
                                AccessibleRef {
                                    destination: p_dest,
                                    path: p_path.to_string(),
                                }
                            });
                            CachedAtspiEntry {
                                accessible: AccessibleRef {
                                    destination: dest,
                                    path: path.to_string(),
                                },
                                parent,
                                index_in_parent,
                                interfaces: ifaces.into_iter().collect(),
                                name,
                                role: atspi_role_name(role_id).to_owned(),
                                description,
                                states,
                            }
                        },
                    )
                    .collect(),
            );
        }
        if let Ok(legacy) = body.deserialize::<Vec<RawCacheItemLegacy>>() {
            return Some(
                legacy
                    .into_iter()
                    .filter(|((dest, path), ..)| !dest.is_empty() && path.as_str() != "/")
                    .enumerate()
                    .map(
                        |(
                            idx,
                            (
                                (dest, path),
                                _app,
                                (p_dest, p_path),
                                _children,
                                ifaces,
                                name,
                                role_id,
                                description,
                                states,
                            ),
                        )| {
                            let parent = (!p_dest.is_empty() && p_path.as_str() != "/").then(|| {
                                AccessibleRef {
                                    destination: p_dest,
                                    path: p_path.to_string(),
                                }
                            });
                            CachedAtspiEntry {
                                accessible: AccessibleRef {
                                    destination: dest,
                                    path: path.to_string(),
                                },
                                parent,
                                index_in_parent: idx as i32,
                                interfaces: ifaces.into_iter().collect(),
                                name,
                                role: atspi_role_name(role_id).to_owned(),
                                description,
                                states,
                            }
                        },
                    )
                    .collect(),
            );
        }
        None
    }

    async fn snapshot_from_cache(
        &self,
        start: &AccessibleRef,
        max_nodes: usize,
        max_depth: usize,
    ) -> Option<Vec<NodeSnapshot>> {
        let entries = self.fetch_app_cache(&start.destination).await?;
        let mut by_ref: HashMap<AccessibleRef, CachedAtspiEntry> =
            HashMap::with_capacity(entries.len());
        let mut children_by_parent: HashMap<AccessibleRef, Vec<(i32, AccessibleRef)>> =
            HashMap::new();
        for entry in entries {
            if has_state(&entry.states, ATSPI_STATE_DEFUNCT) {
                continue;
            }
            if let Some(parent) = &entry.parent {
                children_by_parent
                    .entry(parent.clone())
                    .or_default()
                    .push((entry.index_in_parent, entry.accessible.clone()));
            }
            by_ref.insert(entry.accessible.clone(), entry);
        }
        if !by_ref.contains_key(start) {
            return None;
        }
        for kids in children_by_parent.values_mut() {
            kids.sort_by_key(|(idx, _)| *idx);
        }

        // Pure in-memory BFS over the bulk-fetched AT-SPI2 cache.
        let mut prelim: Vec<NodeSnapshot> = Vec::with_capacity(max_nodes.min(by_ref.len()));
        let mut seen = HashSet::new();
        let mut queue = VecDeque::from([(start.clone(), None, 0usize)]);
        while let Some((accessible, parent, depth)) = queue.pop_front() {
            if prelim.len() >= max_nodes || depth > max_depth || !seen.insert(accessible.clone()) {
                continue;
            }
            let Some(entry) = by_ref.get(&accessible) else {
                continue;
            };
            let is_secure = entry.role.eq_ignore_ascii_case("password text")
                || entry.role.eq_ignore_ascii_case("password");
            let focused = has_state(&entry.states, ATSPI_STATE_FOCUSED);
            let can_focus = has_state(&entry.states, ATSPI_STATE_FOCUSABLE);
            let visible = entry.states.is_empty()
                || has_state(&entry.states, ATSPI_STATE_SHOWING)
                || has_state(&entry.states, ATSPI_STATE_VISIBLE);
            if let Some(kids) = children_by_parent.get(&accessible) {
                for (_, child) in kids {
                    queue.push_back((child.clone(), Some(accessible.clone()), depth + 1));
                }
            }
            prelim.push(NodeSnapshot {
                reference: String::new(),
                accessible,
                parent,
                name: entry.name.clone(),
                role: entry.role.clone(),
                description: entry.description.clone(),
                value: String::new(),
                interfaces: entry.interfaces.clone(),
                bounds: None,
                is_secure,
                focused,
                can_focus,
                offscreen: !visible,
                depth,
            });
        }

        // Enrich bounds + Text values concurrently in bounded D-Bus waves instead
        // of serial one-by-one round trips.
        for chunk in prelim.chunks_mut(ATSPI_ENRICH_CONCURRENCY) {
            let mut join_set = tokio::task::JoinSet::new();
            for (offset, node) in chunk.iter().enumerate() {
                let client = self.clone();
                let accessible = node.accessible.clone();
                let want_bounds = node.interfaces.contains(COMPONENT);
                let want_text = !node.is_secure && node.interfaces.contains(TEXT);
                join_set.spawn(async move {
                    let (bounds, text) = tokio::join!(
                        async {
                            if want_bounds {
                                client.bounds(&accessible).await
                            } else {
                                None
                            }
                        },
                        async {
                            if want_text {
                                client.read_text(&accessible).await.unwrap_or_default()
                            } else {
                                String::new()
                            }
                        }
                    );
                    (offset, bounds, text)
                });
            }
            while let Some(Ok((offset, bounds, text))) = join_set.join_next().await {
                if let Some(node) = chunk.get_mut(offset) {
                    node.bounds = bounds;
                    if node.bounds.is_none() {
                        node.offscreen = true;
                    }
                    node.value = text;
                }
            }
        }
        Some(prelim)
    }

    pub async fn snapshot_from(
        &self,
        start: &AccessibleRef,
        max_nodes: usize,
        max_depth: usize,
    ) -> Result<Vec<NodeSnapshot>, ProtocolError> {
        if let Some(cached) = self.snapshot_from_cache(start, max_nodes, max_depth).await {
            if !cached.is_empty() {
                return Ok(cached);
            }
        }
        // Pipelined BFS fallback for toolkits without org.a11y.atspi.Cache:
        // issues all D-Bus property/method calls per node concurrently via tokio::join!.
        let mut result = Vec::new();
        let mut seen = HashSet::new();
        let mut queue = VecDeque::from([(start.clone(), None, 0usize)]);
        while let Some((accessible, parent, depth)) = queue.pop_front() {
            if result.len() >= max_nodes || depth > max_depth || !seen.insert(accessible.clone()) {
                continue;
            }
            let (interfaces, role, name, description, states, children, bounds) = tokio::join!(
                self.interfaces(&accessible),
                self.role(&accessible),
                self.string_property(&accessible, "Name"),
                self.string_property(&accessible, "Description"),
                self.states(&accessible),
                self.children(&accessible),
                self.bounds(&accessible),
            );
            if has_state(&states, ATSPI_STATE_DEFUNCT) {
                continue;
            }
            let is_secure =
                role.eq_ignore_ascii_case("password text") || role.eq_ignore_ascii_case("password");
            let value = if !is_secure && interfaces.contains(TEXT) {
                self.read_text(&accessible).await.unwrap_or_default()
            } else {
                String::new()
            };
            let focused = has_state(&states, ATSPI_STATE_FOCUSED);
            let can_focus = has_state(&states, ATSPI_STATE_FOCUSABLE);
            let offscreen = bounds.is_none()
                || (!states.is_empty()
                    && !has_state(&states, ATSPI_STATE_SHOWING)
                    && !has_state(&states, ATSPI_STATE_VISIBLE));
            for child in children.unwrap_or_default() {
                queue.push_back((child, Some(accessible.clone()), depth + 1));
            }
            result.push(NodeSnapshot {
                reference: String::new(),
                bounds,
                accessible,
                parent,
                name,
                role,
                description,
                value,
                interfaces,
                is_secure,
                focused,
                can_focus,
                offscreen,
                depth,
            });
        }
        Ok(result)
    }

    pub async fn read_text(&self, accessible: &AccessibleRef) -> Result<String, ProtocolError> {
        let proxy = self.proxy(accessible, TEXT).await?;
        proxy
            .call("GetText", &(0i32, -1i32))
            .await
            .map_err(atspi_error)
    }

    pub async fn press(&self, node: &NodeSnapshot) -> Result<bool, ProtocolError> {
        if !node.interfaces.contains(ACTION) {
            return Err(ProtocolError::new(
                "Target does not expose the AT-SPI Action interface",
                ErrorCode::CapabilityDeferred,
            ));
        }
        let proxy = self.proxy(&node.accessible, ACTION).await?;
        let action_count = bounded_action_count(proxy.get_property::<i32>("NActions").await.ok())?;
        let mut names = Vec::new();
        if action_count > 1 {
            names.reserve(action_count);
            for index in 0..action_count {
                let name: String = proxy
                    .call("GetName", &(index as i32))
                    .await
                    .unwrap_or_default();
                names.push(name);
            }
        }
        let Some(action_index) = selected_action_index(action_count, &names) else {
            return Ok(false);
        };
        proxy
            .call("DoAction", &(action_index))
            .await
            .map_err(atspi_error)
    }

    pub async fn set_text(&self, node: &NodeSnapshot, text: &str) -> Result<bool, ProtocolError> {
        if !node.interfaces.contains(EDITABLE_TEXT) {
            return Err(ProtocolError::new(
                "Target does not expose the AT-SPI EditableText interface",
                ErrorCode::CapabilityDeferred,
            ));
        }
        let proxy = self.proxy(&node.accessible, EDITABLE_TEXT).await?;
        proxy
            .call("SetTextContents", &(text))
            .await
            .map_err(atspi_error)
    }
}

pub fn root_json(reference: &str, root: &RootSnapshot, z_order: usize) -> Value {
    let kind = if root.role.to_lowercase().contains("dialog") {
        "dialog"
    } else {
        "window"
    };
    let frame = root
        .frame
        .as_ref()
        .map(|r| json!({"x":r.x,"y":r.y,"width":r.width,"height":r.height}))
        .unwrap_or_else(|| json!({"x":0,"y":0,"width":0,"height":0}));
    json!({
        "kind": kind,
        "rootRef": reference,
        "windowRef": reference,
        "ref": reference,
        "windowId": root.x11_window,
        "title": root.name,
        "pid": root.pid,
        "appName": root.app_name,
        "processName": root.app_name,
        "role": root.role,
        "subrole": "",
        "zOrder": root.z_order.unwrap_or(z_order),
        "framePoints": frame,
        "bounds": frame,
        "scaleFactor": 1.0,
        "isFocused": root.is_focused,
        "isMain": root.is_focused || z_order == 0,
        "isMinimized": root.is_minimized,
        "isOnscreen": true,
        "isModal": kind == "dialog",
        "metadata": {"backend":"at-spi2","busName":root.accessible.destination,"objectPath":root.accessible.path},
        "isBrowser": false,
        "browserFamily": Value::Null
    })
}

pub fn outline_json(root: &RootSnapshot, nodes: &[NodeSnapshot], max_nodes: usize) -> Value {
    let mut descendants: HashMap<AccessibleRef, Vec<Value>> = HashMap::new();
    let mut roots = Vec::new();
    for node in nodes.iter().rev() {
        let rect = node
            .bounds
            .as_ref()
            .map(|r| {
                let origin_x = root.frame.as_ref().map(|f| f.x).unwrap_or(0);
                let origin_y = root.frame.as_ref().map(|f| f.y).unwrap_or(0);
                json!({"x":relative_coordinate(r.x, origin_x),"y":relative_coordinate(r.y, origin_y),"w":r.width,"h":r.height})
            })
            .unwrap_or_else(|| json!({"x":0,"y":0,"w":0,"h":0}));
        let can_press = node.interfaces.contains(ACTION);
        let can_set_value = node.interfaces.contains(EDITABLE_TEXT);
        let mut actions = Vec::new();
        if can_press {
            actions.push("press");
        }
        if can_set_value {
            actions.push("setValue");
        }
        let mut children = descendants.remove(&node.accessible).unwrap_or_default();
        children.reverse();
        let value = json!({
            "ref": node.reference,
            "role": node.role,
            "subrole": "",
            "identifier": node.accessible.path,
            "title": node.name,
            "description": node.description,
            "value": if node.is_secure { "" } else { &node.value },
            "actions": actions,
            "canPress": can_press,
            "canFocus": node.can_focus,
            "canSetValue": can_set_value,
            "canScroll": false,
            "canIncrement": false,
            "canDecrement": false,
            "isTextInput": can_set_value,
            "rect": rect,
            "focused": node.focused,
            "offscreen": node.offscreen || node.bounds.is_none(),
            "pictureOnly": false,
            "truncated": nodes.len() >= max_nodes && node.depth == 0,
            "text": if node.value.is_empty() || node.is_secure { json!([]) } else {
                json!([{"string":node.value,"confidence":1.0,"rect":rect}])
            },
            "children": children
        });
        if let Some(parent) = &node.parent {
            descendants.entry(parent.clone()).or_default().push(value);
        } else {
            roots.push(value);
        }
    }
    roots.reverse();
    if roots.is_empty() {
        json!({"role":"window","title":"","children":[],"truncated":false})
    } else {
        let mut root = roots.remove(0);
        if !roots.is_empty() {
            root["children"]
                .as_array_mut()
                .expect("children array")
                .extend(roots);
        }
        root
    }
}

fn normalized_action_name(name: &str) -> String {
    name.trim()
        .to_ascii_lowercase()
        .replace(['-', '_'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn activation_action_index(names: &[String]) -> usize {
    const PRIORITY: [&str; 5] = ["activate", "click", "press", "invoke", "open"];
    PRIORITY
        .iter()
        .find_map(|wanted| {
            names
                .iter()
                .position(|name| normalized_action_name(name) == *wanted)
        })
        .unwrap_or(0)
}

fn selected_action_index(action_count: usize, names: &[String]) -> Option<i32> {
    match action_count {
        0 => None,
        1 => Some(0),
        _ => Some(activation_action_index(names) as i32),
    }
}

fn bounded_action_count(raw_count: Option<i32>) -> Result<usize, ProtocolError> {
    let count = raw_count.unwrap_or(0);
    if count <= 1 {
        return Ok(count.max(0) as usize);
    }
    let count = usize::try_from(count).map_err(|_| {
        ProtocolError::new(
            "AT-SPI action count is invalid",
            ErrorCode::CapabilityDeferred,
        )
    })?;
    if count > MAX_ATSPI_ACTIONS {
        return Err(ProtocolError::new(
            format!(
                "AT-SPI target exposes {count} actions; maximum supported is {MAX_ATSPI_ACTIONS}"
            ),
            ErrorCode::CapabilityDeferred,
        ));
    }
    Ok(count)
}

fn relative_coordinate(value: i32, origin: i32) -> i32 {
    value.saturating_sub(origin)
}

fn positive_application_pid(application_id: i32) -> Option<u64> {
    u64::try_from(application_id).ok().filter(|pid| *pid > 0)
}

fn fallback_application_pid(application_id: i32, connection_pid: Option<u32>) -> u64 {
    positive_application_pid(application_id)
        .or_else(|| connection_pid.filter(|pid| *pid > 0).map(u64::from))
        .unwrap_or(0)
}

fn unavailable(error: impl std::fmt::Display) -> ProtocolError {
    ProtocolError::new(
        format!("AT-SPI2 is unavailable: {error}"),
        ErrorCode::CapabilityDeferred,
    )
}

fn atspi_error(error: impl std::fmt::Display) -> ProtocolError {
    ProtocolError::new(
        format!("AT-SPI2 request failed: {error}"),
        ErrorCode::InternalError,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn activation_action_selection_prefers_semantics_over_index_zero() {
        let row = ["expand or contract", "edit", "activate"].map(str::to_owned);
        assert_eq!(activation_action_index(&row), 2);
        let mixed = ["open", "press", "click"].map(str::to_owned);
        assert_eq!(activation_action_index(&mixed), 2);
        let unsupported = ["expand or contract", "edit"].map(str::to_owned);
        assert_eq!(activation_action_index(&unsupported), 0);
        assert_eq!(activation_action_index(&["  InVoKe  ".into()]), 0);
    }

    #[test]
    fn action_count_and_dispatch_boundaries_are_explicit() {
        assert_eq!(bounded_action_count(Some(0)).unwrap(), 0);
        assert_eq!(selected_action_index(0, &[]), None);
        assert_eq!(bounded_action_count(Some(1)).unwrap(), 1);
        assert_eq!(selected_action_index(1, &[]), Some(0));

        let mut names = vec!["edit".to_owned(); 64];
        names[63] = "activate".to_owned();
        assert_eq!(bounded_action_count(Some(64)).unwrap(), 64);
        assert_eq!(selected_action_index(64, &names), Some(63));
        assert!(bounded_action_count(Some(65)).is_err());
        assert!(bounded_action_count(Some(i32::MAX)).is_err());
    }

    #[test]
    fn relative_coordinates_saturate_instead_of_overflowing() {
        assert_eq!(relative_coordinate(i32::MIN, i32::MAX), i32::MIN);
        assert_eq!(relative_coordinate(i32::MAX, i32::MIN), i32::MAX);
        assert_eq!(relative_coordinate(355, 100), 255);
    }

    #[test]
    fn application_pid_prefers_positive_atspi_id_then_bus_fallback() {
        assert_eq!(fallback_application_pid(42, Some(99)), 42);
        assert_eq!(fallback_application_pid(0, Some(99)), 99);
        assert_eq!(fallback_application_pid(-1, Some(99)), 99);
        assert_eq!(fallback_application_pid(0, Some(0)), 0);
        assert_eq!(fallback_application_pid(0, None), 0);
    }

    #[tokio::test]
    #[ignore = "requires a live session AT-SPI bus"]
    async fn connects_through_get_address_method() {
        AtspiClient::connect()
            .await
            .expect("org.a11y.Bus.GetAddress should return a usable bus address");
    }

    #[test]
    fn root_shape_has_cross_platform_aliases() {
        let root = RootSnapshot {
            accessible: AccessibleRef {
                destination: ":1.2".into(),
                path: "/window".into(),
            },
            pid: 42,
            name: "Editor".into(),
            app_name: "Text Editor".into(),
            role: "frame".into(),
            frame: Some(Rect {
                x: 1,
                y: 2,
                width: 3,
                height: 4,
            }),
            x11_window: Some(99),
            is_focused: true,
            is_minimized: false,
            z_order: Some(0),
        };
        let value = root_json("@w1", &root, 0);
        assert_eq!(value["rootRef"], "@w1");
        assert_eq!(value["windowRef"], "@w1");
        assert_eq!(value["windowId"], 99);
        assert_eq!(value["metadata"]["backend"], "at-spi2");
        assert_eq!(value["title"], "Editor");
        assert_eq!(value["appName"], "Text Editor");
        assert_eq!(value["processName"], "Text Editor");

        let mut wayland_root = root;
        wayland_root.x11_window = None;
        assert!(root_json("@w2", &wayland_root, 0)["windowId"].is_null());
    }
}
