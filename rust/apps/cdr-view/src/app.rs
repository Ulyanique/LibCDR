//! Main application state and UI.

use std::path::{Path, PathBuf};

use cdr_container::Archive;
use cdr_dat::{HexDumpOptions, RiffFile, hex_dump};
use cdr_model::Document;
use cdr_preview::extract_thumbnail;
use eframe::egui::{self, Color32, RichText, ScrollArea, Sense, Ui};

/// Top-level egui application.
pub struct CdrViewApp {
    status: String,
    error: Option<String>,
    document_path: Option<PathBuf>,
    info_lines: Vec<String>,
    archive_entries: Vec<EntryRow>,
    selected_entry: Option<usize>,
    hex_text: String,
    riff_text: String,
    properties: Vec<(String, String)>,
    doc_tree: String,
    thumbnail: Option<egui::TextureHandle>,
    open_request: bool,
    initial_path: Option<PathBuf>,
}

#[derive(Clone)]
struct EntryRow {
    path: String,
    size: u64,
    kind: String,
}

impl CdrViewApp {
    /// Create the app; optionally open a path from CLI args.
    pub fn new(cc: &eframe::CreationContext<'_>) -> Self {
        configure_style(&cc.egui_ctx);

        let initial_path = std::env::args().nth(1).map(PathBuf::from);
        let mut app = Self {
            status: "Откройте .cdr файл (File → Open или Ctrl+O)".into(),
            error: None,
            document_path: None,
            info_lines: Vec::new(),
            archive_entries: Vec::new(),
            selected_entry: None,
            hex_text: String::new(),
            riff_text: String::new(),
            properties: Vec::new(),
            doc_tree: String::new(),
            thumbnail: None,
            open_request: false,
            initial_path,
        };

        if let Some(path) = app.initial_path.clone() {
            app.load_path(&cc.egui_ctx, &path);
        }

        app
    }

    fn load_path(&mut self, ctx: &egui::Context, path: &Path) {
        self.error = None;
        self.thumbnail = None;
        self.selected_entry = None;
        self.hex_text.clear();
        self.riff_text.clear();
        self.properties.clear();

        match load_document(path) {
            Ok(loaded) => {
                self.document_path = Some(path.to_path_buf());
                self.info_lines = loaded.info_lines;
                self.archive_entries = loaded.entries;
                self.doc_tree = loaded.doc_tree;
                self.status = format!("Загружено: {}", path.display());

                if let Some(png) = loaded.thumbnail_png {
                    self.thumbnail = texture_from_png(ctx, "thumbnail", &png);
                }

                // Auto-select root.dat when present.
                if let Some(idx) = self
                    .archive_entries
                    .iter()
                    .position(|e| e.path == "content/root.dat")
                {
                    self.select_entry(idx, path);
                }
            }
            Err(err) => {
                self.document_path = None;
                self.info_lines.clear();
                self.archive_entries.clear();
                self.doc_tree.clear();
                self.error = Some(err);
                self.status = "Ошибка загрузки".into();
            }
        }
    }

    fn select_entry(&mut self, index: usize, archive_path: &Path) {
        self.selected_entry = Some(index);
        let Some(entry) = self.archive_entries.get(index).cloned() else {
            return;
        };

        self.properties = vec![
            ("Path".into(), entry.path.clone()),
            ("Size".into(), format!("{} bytes", entry.size)),
            ("Kind".into(), entry.kind.clone()),
        ];
        self.hex_text = String::from("Reading…");
        self.riff_text.clear();

        match read_entry_bytes(archive_path, &entry.path) {
            Ok(bytes) => {
                self.properties
                    .push(("Loaded".into(), format!("{} bytes", bytes.len())));

                if entry.path.ends_with(".dat") || looks_binary(&bytes) {
                    if let Ok(riff) = RiffFile::parse_named(&bytes, Some(entry.path.clone())) {
                        self.properties.push((
                            "RIFF form".into(),
                            riff.root.form_type.clone().unwrap_or_else(|| "—".into()),
                        ));
                        self.properties
                            .push(("Chunks".into(), riff.root.node_count().to_string()));
                        self.riff_text = riff.tree();
                    } else {
                        self.riff_text = "(не RIFF)".into();
                    }
                } else if let Ok(text) = String::from_utf8(bytes.clone()) {
                    self.riff_text = text.chars().take(4000).collect();
                    if text.len() > 4000 {
                        self.riff_text.push_str("\n…");
                    }
                }

                self.hex_text = hex_dump(
                    &bytes,
                    &HexDumpOptions {
                        width: 16,
                        base_offset: 0,
                        max_bytes: Some(1024),
                    },
                );
            }
            Err(err) => {
                self.hex_text = format!("Ошибка чтения: {err}");
                self.riff_text.clear();
            }
        }
    }

    fn request_open(&mut self) {
        self.open_request = true;
    }

    fn poll_open_dialog(&mut self, ctx: &egui::Context) {
        if !self.open_request {
            return;
        }
        self.open_request = false;

        let file = rfd::FileDialog::new()
            .add_filter("CorelDRAW", &["cdr"])
            .add_filter("All files", &["*"])
            .set_title("Open CorelDRAW document")
            .pick_file();

        if let Some(path) = file {
            self.load_path(ctx, &path);
        }
    }
}

impl eframe::App for CdrViewApp {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        self.poll_open_dialog(ctx);

        if ctx.input(|i| i.modifiers.command && i.key_pressed(egui::Key::O)) {
            self.request_open();
        }

        egui::TopBottomPanel::top("menu").show(ctx, |ui| {
            egui::menu::bar(ui, |ui| {
                ui.menu_button("File", |ui| {
                    if ui.button("Open…    Ctrl+O").clicked() {
                        ui.close_menu();
                        self.request_open();
                    }
                    if ui.button("Quit").clicked() {
                        ui.close_menu();
                        ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                    }
                });
                ui.menu_button("Help", |ui| {
                    ui.label("cdr-rs inspector");
                    ui.label("Phase 1–2: archive + RIFF research UI");
                });
            });

            ui.horizontal(|ui| {
                if ui.button("Open .cdr").clicked() {
                    self.request_open();
                }
                if let Some(path) = &self.document_path {
                    ui.separator();
                    ui.monospace(path.display().to_string());
                }
            });
        });

        egui::TopBottomPanel::bottom("status").show(ctx, |ui| {
            ui.horizontal(|ui| {
                ui.label(&self.status);
                if let Some(err) = &self.error {
                    ui.separator();
                    ui.colored_label(Color32::from_rgb(200, 60, 60), err);
                }
            });
        });

        egui::SidePanel::left("explorer")
            .default_width(320.0)
            .resizable(true)
            .show(ctx, |ui| {
                ui.heading("Explorer");
                ui.separator();

                ui.label(RichText::new("Document").strong());
                ScrollArea::vertical()
                    .id_salt("doc_tree")
                    .max_height(180.0)
                    .show(ui, |ui| {
                        if self.doc_tree.is_empty() {
                            ui.weak("Нет документа");
                        } else {
                            ui.monospace(&self.doc_tree);
                        }
                    });

                ui.add_space(8.0);
                ui.label(RichText::new("Archive").strong());
                let mut clicked_entry = None;
                ScrollArea::vertical()
                    .id_salt("archive_tree")
                    .show(ui, |ui| {
                        for (idx, entry) in self.archive_entries.iter().enumerate() {
                            let selected = self.selected_entry == Some(idx);
                            let label = format!("{}  ({})", entry.path, human_size(entry.size));
                            if ui.selectable_label(selected, label).clicked() {
                                clicked_entry = Some(idx);
                            }
                        }
                    });
                if let (Some(idx), Some(path)) = (clicked_entry, self.document_path.clone()) {
                    self.select_entry(idx, &path);
                }
            });

        egui::SidePanel::right("properties")
            .default_width(300.0)
            .resizable(true)
            .show(ctx, |ui| {
                ui.heading("Properties");
                ui.separator();
                if self.properties.is_empty() {
                    ui.weak("Выберите файл в архиве");
                } else {
                    egui::Grid::new("props")
                        .num_columns(2)
                        .striped(true)
                        .show(ui, |ui| {
                            for (k, v) in &self.properties {
                                ui.strong(k);
                                ui.monospace(v);
                                ui.end_row();
                            }
                        });
                }

                ui.add_space(12.0);
                ui.label(RichText::new("Summary").strong());
                for line in &self.info_lines {
                    ui.monospace(line);
                }

                if let Some(tex) = &self.thumbnail {
                    ui.add_space(12.0);
                    ui.label(RichText::new("Preview").strong());
                    let max_w = ui.available_width();
                    let size = tex.size_vec2();
                    let scale = (max_w / size.x).min(1.0);
                    ui.image((tex.id(), size * scale));
                }
            });

        egui::CentralPanel::default().show(ctx, |ui| {
            ui.heading("Structure / Hex");
            ui.separator();

            egui::TopBottomPanel::top("riff_panel")
                .resizable(true)
                .default_height(280.0)
                .show_inside(ui, |ui| {
                    ui.label(RichText::new("Structure").strong());
                    ScrollArea::both().id_salt("riff").show(ui, |ui| {
                        if self.riff_text.is_empty() {
                            ui.weak("Нет данных");
                        } else {
                            selectable_mono(ui, &self.riff_text);
                        }
                    });
                });

            ui.label(RichText::new("Hex View").strong());
            ScrollArea::both().id_salt("hex").show(ui, |ui| {
                if self.hex_text.is_empty() {
                    ui.weak("Нет данных");
                } else {
                    selectable_mono(ui, &self.hex_text);
                }
            });
        });
    }
}

struct LoadedDoc {
    info_lines: Vec<String>,
    entries: Vec<EntryRow>,
    doc_tree: String,
    thumbnail_png: Option<Vec<u8>>,
}

fn load_document(path: &Path) -> Result<LoadedDoc, String> {
    let mut archive = Archive::open(path).map_err(|e| e.to_string())?;
    let info = archive.info();
    let doc =
        Document::from_archive(&mut archive, &Default::default()).map_err(|e| e.to_string())?;

    let mut info_lines = vec![
        format!("mimetype: {}", info.mimetype),
        format!("entries:  {}", info.entry_count),
        format!(
            "size:     {} / {} (raw/zip)",
            human_size(info.total_uncompressed),
            human_size(info.total_compressed)
        ),
    ];
    if let Some(v) = doc.version() {
        info_lines.push(format!("version:  {v}"));
    }
    if let Some(meta) = &doc.metadata {
        if let Some(p) = meta.num_pages {
            info_lines.push(format!("pages:    {p}"));
        }
        if let Some(l) = meta.num_layers {
            info_lines.push(format!("layers:   {l}"));
        }
        if let Some(size) = &meta.page_size_name {
            info_lines.push(format!("page:     {size}"));
        }
        if !meta.fonts_used.is_empty() {
            info_lines.push(format!("fonts:    {}", meta.fonts_used.join(", ")));
        }
    }
    info_lines.push(format!("resources:{}", doc.resources.len()));
    info_lines.push(format!("riff files:{}", doc.riff_summaries.len()));

    let entries = archive
        .entries()
        .iter()
        .filter(|e| !e.is_dir)
        .map(|e| EntryRow {
            path: e.path.clone(),
            size: e.size,
            kind: classify_entry(&e.path),
        })
        .collect();

    let thumbnail_png = extract_thumbnail(&mut archive).ok().map(|p| p.bytes);

    Ok(LoadedDoc {
        info_lines,
        entries,
        doc_tree: doc.render_tree(),
        thumbnail_png,
    })
}

fn read_entry_bytes(archive_path: &Path, entry: &str) -> Result<Vec<u8>, String> {
    let mut archive = Archive::open(archive_path).map_err(|e| e.to_string())?;
    archive.read(entry).map_err(|e| e.to_string())
}

fn classify_entry(path: &str) -> String {
    let lower = path.to_ascii_lowercase();
    if lower == "mimetype" {
        "mimetype".into()
    } else if lower.ends_with(".dat") {
        "dat".into()
    } else if lower.ends_with(".xml") {
        "xml".into()
    } else if lower.ends_with(".png") {
        "preview".into()
    } else if lower.starts_with("embed/") {
        "embed".into()
    } else if lower.ends_with(".cdss") {
        "styles".into()
    } else {
        "file".into()
    }
}

fn looks_binary(bytes: &[u8]) -> bool {
    bytes
        .iter()
        .take(64)
        .any(|&b| b == 0 || !(b.is_ascii_graphic() || b.is_ascii_whitespace()))
}

fn human_size(n: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = KB * 1024.0;
    let n = n as f64;
    if n >= MB {
        format!("{:.1} MB", n / MB)
    } else if n >= KB {
        format!("{:.1} KB", n / KB)
    } else {
        format!("{n:.0} B")
    }
}

fn texture_from_png(ctx: &egui::Context, name: &str, png: &[u8]) -> Option<egui::TextureHandle> {
    let img = image::load_from_memory(png).ok()?.into_rgba8();
    let size = [img.width() as usize, img.height() as usize];
    let color = egui::ColorImage::from_rgba_unmultiplied(size, img.as_raw());
    Some(ctx.load_texture(name, color, egui::TextureOptions::LINEAR))
}

fn selectable_mono(ui: &mut Ui, text: &str) {
    let job = egui::text::LayoutJob::single_section(
        text.to_owned(),
        egui::TextFormat {
            font_id: egui::FontId::monospace(12.0),
            color: ui.visuals().text_color(),
            ..Default::default()
        },
    );
    let galley = ui.fonts(|f| f.layout_job(job));
    let (response, painter) = ui.allocate_painter(galley.size(), Sense::click_and_drag());
    painter.galley(response.rect.min, galley, ui.visuals().text_color());
    if response.clicked() {
        ui.ctx().copy_text(text.to_owned());
    }
}

fn configure_style(ctx: &egui::Context) {
    let mut style = (*ctx.style()).clone();
    style.spacing.item_spacing = egui::vec2(8.0, 6.0);
    style.visuals.window_fill = Color32::from_rgb(245, 246, 248);
    style.visuals.panel_fill = Color32::from_rgb(250, 251, 252);
    ctx.set_style(style);
}
