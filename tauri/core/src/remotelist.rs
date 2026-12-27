//! The lists the phone browses (favourites, "Continue watching", search and a series' episodes) and the finding of
//! what it asks to play. The lists hold ids, names, logos and places. Nothing from a category that is locked with the
//! PIN is in them or can be played.
use crate::catalog::{item_id, Catalog, Data, Entry, Item};
use crate::error::{AppError, Res};
use crate::js::*;
use crate::remote::{active, logins};
use crate::store::{Db, Source, Store};
use icu_normalizer::DecomposingNormalizerBorrowed;
use percent_encoding::percent_decode_str;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use url::Url;

const KINDS: [&str; 3] = ["live", "movie", "series"];

/// Most results of each kind that a search gives.
const SEARCH_MAX: usize = 50;

/// What the phone's requests are answered from: the playlist, its locks while a PIN is set, and its saved state.
pub struct View {
    pub src: Source,
    logins: Vec<String>,
    /// "live:3" and the like.
    locked: Vec<String>,
    /// The favourites: `{"live": [id], "movie": [id], "series": [id]}`.
    fav: Value,
    /// The "Continue watching" entries, newest first.
    recents: Vec<Value>,
}

pub fn view(store: &Store) -> Res<View> {
    let db = store.db();
    let src = active(&db).ok_or_else(|| AppError::status(404, "Add a playlist on the PC first."))?.clone();
    let saved = |what: &str| db.state.get(what).and_then(|of| of.get(&src.id)).cloned().unwrap_or_default();
    let recents = match saved("recents") {
        Value::Array(a) => a,
        _ => Vec::new(),
    };
    Ok(View { logins: logins(&src), locked: locks(&db, &src.id), fav: saved("fav"), recents, src })
}

/// A playlist's locks, "live:3" and the like; none while no PIN is set.
fn locks(db: &Db, src: &str) -> Vec<String> {
    if db.pin.is_none() {
        return Vec::new();
    }
    let of_playlist = db.state.get("locked").and_then(|of| of.get(src)).and_then(Value::as_array);
    of_playlist.into_iter().flatten().filter_map(|l| l.as_str().map(str::to_string)).collect()
}

fn is_locked(locked: &[String], ty: &str, cat: &str) -> bool {
    locked.iter().any(|l| l.split_once(':') == Some((ty, cat)))
}

/// Whether the phone must not be told the name of what is cast, because it is, or may be, in a locked category. The
/// locks are those of the playlist it was cast from. Only a list already in memory is looked in: the phone asks every
/// few seconds, and the provider must not be asked for that. `item` is the series for an episode.
pub fn withheld(store: &Store, catalog: &Catalog, src: &str, ty: &str, item: &str) -> bool {
    let (locked, source) = {
        let db = store.db();
        (locks(&db, src), db.sources.iter().find(|s| s.id == src).cloned())
    };
    if !locked.iter().any(|l| l.split_once(':').is_some_and(|(kind, _)| kind == ty)) {
        return false;
    }
    // Named only when the list has it in a category that is not locked. No list, or no such item (a series cast
    // without saying which series): it cannot be told, so it is not named.
    let list = source.and_then(|s| catalog.loaded_type(&s, ty));
    !list.is_some_and(|list| of_kind(&list, ty).iter().any(|it| item_id(it) == item && !is_locked(&locked, ty, &it.c)))
}

impl View {
    /// Whether this category of this kind is locked.
    pub fn hidden(&self, ty: &str, cat: &str) -> bool {
        is_locked(&self.locked, ty, cat)
    }

    /// The "Continue watching" entry of an item.
    fn recent_of(&self, ty: &str, id: &str) -> Option<&Value> {
        self.recents.iter().find(|r| r["type"] == ty && js_string(&r["id"]) == id)
    }

    /// An item as the phone gets it. `stream`: see `stream_of`.
    fn entry(&self, ty: &str, it: &Item, stream: Option<&str>) -> Value {
        let id = item_id(it);
        let saved = seconds(self.recent_of(ty, &id).map(|r| &r["pos"]));
        let mut logins = self.logins.clone();
        logins.extend(stream.and_then(path_login).into_iter().flatten());
        json!({ "type": ty, "id": id, "name": it.n, "logo": logo(&it.l, &logins), "saved": saved })
    }
}

pub async fn favorites(catalog: &Arc<Catalog>, v: &View) -> Res<Value> {
    let mut out = json!({ "playlist": v.src.id, "live": [], "movie": [], "series": [] });
    let ids = |ty: &str| v.fav[ty].as_array().into_iter().flatten().map(js_string).collect::<Vec<_>>();
    let kinds: Vec<&str> = KINDS.into_iter().filter(|ty| !ids(ty).is_empty()).collect();
    for (ty, list) in lists(catalog, v, &kinds).await? {
        let ids = ids(ty);
        let items = pick_from(&list, v, ty, &ids);
        out[ty] = ids.iter().filter_map(|id| items.get(id)).map(|p| v.entry(ty, &p.item, p.stream.as_deref())).collect();
    }
    Ok(out)
}

/// "Continue watching", in the PC's order. An entry whose list cannot be loaded is left out: whether it is locked cannot
/// be told.
pub async fn recent(catalog: &Arc<Catalog>, v: &View) -> Res<Value> {
    let ids = |ty: &str| v.recents.iter().filter(|r| r["type"] == ty).map(|r| js_string(&r["id"])).collect::<Vec<_>>();
    let kinds: Vec<&str> = ["movie", "series"].into_iter().filter(|ty| !ids(ty).is_empty()).collect();
    let lists = lists(catalog, v, &kinds).await?;
    let found: HashMap<&str, _> = lists.iter().map(|(ty, list)| (*ty, pick_from(list, v, ty, &ids(ty)))).collect();
    let item = |r: &Value| {
        let ty = r["type"].as_str()?;
        let picked = found.get(ty)?.get(&js_string(&r["id"]))?;
        let mut out = v.entry(ty, &picked.item, picked.stream.as_deref());
        // only a series has an episode
        let ep = &r["ep"];
        out["dur"] = seconds(r.get("dur"));
        out["episode"] = if ep["i"].is_null() { Value::Null } else { js_string(&ep["i"]).into() };
        out["label"] = if ep["season"].is_null() || ep["num"].is_null() {
            "".into()
        } else {
            format!("S{}·E{}", js_string(&ep["season"]), js_string(&ep["num"])).into()
        };
        Some(out)
    };
    Ok(json!({ "playlist": v.src.id, "items": v.recents.iter().filter_map(item).collect::<Vec<_>>() }))
}

/// Items whose name holds `q`, from 2 characters on.
pub async fn search(catalog: &Arc<Catalog>, v: &View, q: &str) -> Res<Value> {
    let q = fold(q.trim());
    let mut out = json!({ "playlist": v.src.id, "live": [], "movie": [], "series": [] });
    if q.chars().count() < 2 {
        return Ok(out);
    }
    for (ty, list) in lists(catalog, v, &KINDS).await? {
        let found = of_kind(&list, ty).iter().filter(|it| !v.hidden(ty, &it.c) && fold(&it.n).contains(&q));
        out[ty] = found.take(SEARCH_MAX).map(|it| v.entry(ty, it, stream_of(&list, it))).collect();
    }
    Ok(out)
}

/// The lists of these kinds, loaded one after another: a provider may allow one connection. One that cannot be loaded
/// is left out, as some providers do not have every kind; it is an error only when none of them can be.
async fn lists<'a>(catalog: &Arc<Catalog>, v: &View, kinds: &[&'a str]) -> Res<Vec<(&'a str, Arc<Entry>)>> {
    let mut loaded = Vec::new();
    let mut failed = None;
    for &ty in kinds {
        match catalog.get_type(&v.src, ty).await {
            Ok(list) => loaded.push((ty, list)),
            // An M3U playlist is one list for every kind: no use asking for it again.
            Err(e) if v.src.kind != "xtream" => return Err(e),
            Err(e) => failed = Some(e),
        }
    }
    match failed {
        Some(e) if loaded.is_empty() => Err(e),
        _ => Ok(loaded),
    }
}

/// What the phone asked to play, as the list has it.
pub struct Chosen {
    pub ty: String,
    /// What is streamed: the item, or the episode of a series.
    pub id: String,
    /// The film, the channel, or the series the episode belongs to.
    pub item: String,
    pub ext: Option<String>,
    pub title: String,
    /// The saved place in seconds; 0 when there is none.
    pub saved: f64,
    /// The "Continue watching" entry for a film or an episode, shaped like `entry` in `web/js/watch.js`. The cast adds
    /// `pos`: where it starts, then where the TV gets.
    pub recent: Option<Value>,
}

/// Finds a channel, a film, or an episode of a series. 404 when it is not in the list or is locked.
pub async fn choose(catalog: &Arc<Catalog>, v: &View, ty: &str, item: &str, episode: Option<&str>) -> Res<Chosen> {
    if !KINDS.contains(&ty) {
        return Err(gone());
    }
    let items = pick(catalog, v, ty, &[item.to_string()]).await?;
    let it = &items.get(item).ok_or_else(gone)?.item;
    let mut last = v.recent_of(ty, item);
    let mut chosen = Chosen { ty: ty.into(), id: item.into(), item: item.into(), ext: None, title: it.n.clone(), saved: 0.0, recent: None };
    match ty {
        "movie" => {
            let ext = it.x.clone().filter(|x| !x.is_empty()).unwrap_or_else(|| "mp4".into());
            chosen.recent = Some(json!({ "type": ty, "id": it.i, "n": it.n, "l": it.l, "x": ext }));
            chosen.ext = Some(ext);
        }
        "series" => {
            let wanted = episode.ok_or_else(gone)?;
            let detail = catalog.detail(&v.src, ty, item).await?;
            let mut eps = detail["seasons"]
                .as_array()
                .into_iter()
                .flatten()
                .flat_map(|s| s["eps"].as_array().into_iter().flatten().map(move |e| (&s["n"], e)));
            let (season, ep) = eps.find(|(_, e)| js_string(&e["i"]) == wanted).ok_or_else(gone)?;
            chosen.id = wanted.into();
            chosen.ext = ep["x"].as_str().map(str::to_string);
            chosen.title = match ep["t"].as_str() {
                Some(title) if !title.is_empty() => title.into(),
                _ => format!("S{}·E{}", js_string(season), js_string(&ep["num"])),
            };
            chosen.recent = Some(json!({ "type": ty, "id": it.i, "n": it.n, "l": it.l,
                "ep": { "i": ep["i"], "x": ep["x"], "t": chosen.title, "season": season, "num": ep["num"] } }));
            // The saved place belongs to one episode, the one watched last.
            last = last.filter(|r| js_string(&r["ep"]["i"]) == wanted);
        }
        _ => {}
    }
    chosen.saved = seconds(last.map(|r| &r["pos"])).as_f64().unwrap_or(0.0);
    Ok(chosen)
}

fn gone() -> AppError {
    AppError::status(404, "That is not in the list any more.")
}

/// A series' seasons and episodes.
pub async fn series(catalog: &Arc<Catalog>, v: &View, id: &str) -> Res<Value> {
    let items = pick(catalog, v, "series", &[id.to_string()]).await?;
    let it = &items.get(id).ok_or_else(gone)?.item;
    let detail = catalog.detail(&v.src, "series", id).await?;
    // The saved place belongs to one episode, the one watched last.
    let last = v.recent_of("series", id);
    let episode = |e: &Value| {
        let ep = js_string(&e["i"]);
        let saved = seconds(last.filter(|r| js_string(&r["ep"]["i"]) == ep).map(|r| &r["pos"]));
        json!({ "id": ep, "num": e["num"], "title": e["t"], "saved": saved })
    };
    let season = |s: &Value| json!({ "n": s["n"], "eps": s["eps"].as_array().into_iter().flatten().map(episode).collect::<Vec<_>>() });
    let seasons: Vec<Value> = detail["seasons"].as_array().into_iter().flatten().map(season).collect();
    Ok(json!({ "playlist": v.src.id, "name": it.n, "seasons": seasons }))
}

/// The items of one kind. An M3U playlist is loaded whole, an Xtream list one kind at a time.
fn of_kind<'a>(list: &'a Entry, ty: &str) -> &'a [Item] {
    match &list.data {
        Data::Part(part) => &part.items,
        Data::M3u(all) => match ty {
            "live" => &all.live.items,
            "movie" => &all.movie.items,
            _ => &all.series.items,
        },
    }
}

/// An item and its `stream_of`.
struct Picked {
    item: Item,
    stream: Option<String>,
}

/// Those of these ids that are in the list and that the phone may see. With no ids, the list is not loaded.
async fn pick(catalog: &Arc<Catalog>, v: &View, ty: &str, ids: &[String]) -> Res<HashMap<String, Picked>> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    Ok(pick_from(&*catalog.get_type(&v.src, ty).await?, v, ty, ids))
}

fn pick_from(list: &Entry, v: &View, ty: &str, ids: &[String]) -> HashMap<String, Picked> {
    let wanted: HashSet<&str> = ids.iter().map(String::as_str).collect();
    let seen = of_kind(list, ty).iter().filter(|it| !v.hidden(ty, &it.c)).map(|it| (item_id(it), it));
    let picked = |it: &Item| Picked { item: it.clone(), stream: stream_of(list, it).map(str::to_string) };
    seen.filter(|(id, _)| wanted.contains(id.as_str())).map(|(id, it)| (id, picked(it))).collect()
}

/// The address an M3U playlist gives for an item: for a series, that of its first episode, which its logo is from too.
/// None for an Xtream account.
fn stream_of<'a>(list: &'a Entry, it: &Item) -> Option<&'a str> {
    let at = match it.eps.first() {
        Some(ep) => u64::try_from(ep.i).ok()?,
        None => it.i.as_ref()?.as_u64()?,
    };
    list.m3u()?.urls.get(usize::try_from(at).ok()?).map(String::as_str)
}

/// The username and password in a stream's address, when its path is `[/live|/movie|/series]/<user>/<pass>/<number>[.ext]`
/// as Xtream providers make it. Any other path says nothing about a login.
fn path_login(stream: &str) -> Option<[String; 2]> {
    let url = Url::parse(stream).ok()?;
    let mut parts: Vec<&str> = url.path_segments()?.collect();
    if matches!(parts[..], ["live" | "movie" | "series", ..]) {
        parts.remove(0);
    }
    let [user, pass, file] = parts[..] else { return None };
    let number = file.split_once('.').map_or(file, |(number, _)| number);
    if user.is_empty() || pass.is_empty() || number.is_empty() || !number.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some([user, pass].map(|s| percent_decode_str(s).decode_utf8_lossy().into_owned()))
}

/// A saved place or length in seconds; 0 when there is none.
fn seconds(v: Option<&Value>) -> Value {
    let n = to_number_opt(v);
    jnum(if n.is_finite() && n > 0.0 { n } else { 0.0 })
}

/// A logo's address as the phone may have it: "" when it is not a full http, https or data address, has a login before
/// the host, or holds one of these usernames and passwords. One under 4 characters turns up by chance ("p" is in every "http"), so it
/// counts only as a whole path piece or query value.
fn logo<'a>(address: &'a str, logins: &[String]) -> &'a str {
    let Ok(url) = Url::parse(address) else { return "" };
    if !matches!(url.scheme(), "http" | "https" | "data") || !url.username().is_empty() || url.password().is_some() {
        return "";
    }
    let plain = |s: &str| percent_decode_str(s).decode_utf8_lossy().to_lowercase();
    let whole = plain(address);
    let path = url.path_segments().into_iter().flatten().map(plain);
    let pieces: Vec<String> = path.chain(url.query_pairs().map(|(_, value)| value.to_lowercase())).collect();
    let given_away = logins.iter().filter(|s| !s.is_empty()).map(|s| s.to_lowercase()).any(|secret| {
        if secret.chars().count() >= 4 {
            whole.contains(&secret)
        } else {
            pieces.contains(&secret)
        }
    });
    if given_away {
        ""
    } else {
        address
    }
}

/// Text as search compares it, without accents and capitals: `norm` in `web/js/ui.js`.
pub fn fold(s: &str) -> String {
    let apart = DecomposingNormalizerBorrowed::new_nfd().normalize(s);
    apart.chars().filter(|c| !('\u{300}'..='\u{36f}').contains(c)).collect::<String>().to_lowercase()
}

#[cfg(test)]
mod tests {
    use super::{logo, path_login};
    #[test]
    fn a_login_is_read_only_from_a_path_of_the_xtream_shape() {
        for address in [
            "http://tv.example/live/me/p%40ss/100.ts",
            "http://tv.example/movie/me/p%40ss/1.mp4?x=1",
            "http://tv.example/series/me/p%40ss/1.mkv",
            "http://tv.example:8080/me/p%40ss/100",
            "http://tv.example/me/p%40ss/100.m3u8",
        ] {
            assert_eq!(path_login(address), Some(["me".to_string(), "p@ss".to_string()]), "{address}");
        }
        for address in [
            "http://tv.example/live/sports/100.ts",
            "http://tv.example/hls/sports/index.m3u8",
            "http://tv.example/a/b/c/100.ts",
            "http://tv.example/sports/100.ts",
            "http://tv.example//sports/100.ts",
            "http://tv.example/a/b/.ts",
            "http://tv.example/",
            "udp://@239.0.0.1:1234",
            "video.ts",
        ] {
            assert_eq!(path_login(address), None, "{address}");
        }
    }
    #[test]
    fn logos_that_hold_the_login_are_left_out() {
        let logins = ["SomeUser".to_string(), "u".to_string(), "p@ss".to_string()];
        for address in [
            "http://logos.example/someuser.png",
            "http://logos.example/c.png?key=P%40SS",
            "http://logos.example/p%40ss/c.png",
            "http://logos.example/live/u/2.png",
            "http://logos.example/c.png?name=u",
            "http://user:secret@logos.example/c.png",
            "http://token@logos.example/c.png",
            "//logos.example/c.png",
            "ftp://logos.example/c.png",
            "javascript:alert(1)",
            "c.png",
            "",
        ] {
            assert_eq!(logo(address, &logins), "", "{address}");
        }
        for address in ["http://logos.example/1.png", "https://cdn.example/sport/u1.png?size=up", "data:image/png;base64,AAAA"] {
            assert_eq!(logo(address, &logins), address);
        }
        assert_eq!(logo("http://logos.example/1.png", &[String::new()]), "http://logos.example/1.png");
    }
}
