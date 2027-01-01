use proc_macro2::TokenStream;
use quote::{format_ident, quote};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChunkSchema {
    pub name: String,
    pub description: Option<String>,
    pub fields: Vec<ChunkField>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChunkField {
    pub name: String,
    pub field_type: FieldType,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FieldType {
    U8,
    U16,
    U32,
    I32,
    F32,
    F64,
    Utf16,
    Cmyk,
    Guid,
    Indirection,
    Bitfield,
    Bytes(usize),
}

pub fn generate_decoder(schema: &ChunkSchema) -> TokenStream {
    let struct_name = format_ident!("{}Payload", title_case(&schema.name));

    let mut fields_def = Vec::new();
    let mut decode_stmts = Vec::new();
    let mut encode_stmts = Vec::new();
    let mut field_names = Vec::new();
    let mut offset = 0usize;

    for field in &schema.fields {
        let field_name = format_ident!("{}", field.name);
        field_names.push(field_name.clone());

        // [ОБУЧЕНИЕ/ИСПРАВЛЕНИЕ БАГА]
        // Ранее код генерировался так: `#offset..#offset+4`, что при offset = 0
        // разворачивалось в `0usize..0usize+4`. Компилятор Rust и линтер Clippy
        // ругались на бессмысленную операцию сложения (identity_op: x + 0 = x).
        // Как делать не нужно: оставлять вычисления на этап генерации кода, если
        // мы можем вычислить это во время генерации (compile-time of the generator).
        // Правильно: вычисляем `offset_end` заранее и подставляем константу.
        // Это делает сгенерированный код более чистым и читаемым!

        let (rust_type, size, decode_expr, encode_expr) = match field.field_type {
            FieldType::U8 => (
                quote! { u8 },
                1,
                quote! { bytes[#offset] },
                quote! { out[#offset] = self.#field_name; }
            ),
            FieldType::U16 => {
                let offset_end = offset + 2;
                (
                    quote! { u16 },
                    2,
                    quote! { u16::from_le_bytes(bytes[#offset..#offset_end].try_into().unwrap_or([0; 2])) },
                    quote! { out[#offset..#offset_end].copy_from_slice(&self.#field_name.to_le_bytes()); }
                )
            },
            FieldType::I32 => {
                let offset_end = offset + 4;
                (
                    quote! { i32 },
                    4,
                    quote! { i32::from_le_bytes(bytes[#offset..#offset_end].try_into().unwrap_or([0; 4])) },
                    quote! { out[#offset..#offset_end].copy_from_slice(&self.#field_name.to_le_bytes()); }
                )
            },
            FieldType::U32 => {
                let offset_end = offset + 4;
                (
                    quote! { u32 },
                    4,
                    quote! { u32::from_le_bytes(bytes[#offset..#offset_end].try_into().unwrap_or([0; 4])) },
                    quote! { out[#offset..#offset_end].copy_from_slice(&self.#field_name.to_le_bytes()); }
                )
            },
            FieldType::F32 => {
                let offset_end = offset + 4;
                (
                    quote! { f32 },
                    4,
                    quote! { f32::from_le_bytes(bytes[#offset..#offset_end].try_into().unwrap_or([0; 4])) },
                    quote! { out[#offset..#offset_end].copy_from_slice(&self.#field_name.to_le_bytes()); }
                )
            },
            FieldType::F64 => {
                let offset_end = offset + 8;
                (
                    quote! { f64 },
                    8,
                    quote! { f64::from_le_bytes(bytes[#offset..#offset_end].try_into().unwrap_or([0; 8])) },
                    quote! { out[#offset..#offset_end].copy_from_slice(&self.#field_name.to_le_bytes()); }
                )
            },
            FieldType::Cmyk => {
                let offset_end = offset + 4;
                (
                    quote! { [u8; 4] },
                    4,
                    quote! { bytes[#offset..#offset_end].try_into().unwrap_or([0; 4]) },
                    quote! { out[#offset..#offset_end].copy_from_slice(&self.#field_name); }
                )
            },
            FieldType::Guid => {
                let offset_end = offset + 16;
                (
                    quote! { [u8; 16] },
                    16,
                    quote! { bytes[#offset..#offset_end].try_into().unwrap_or([0; 16]) },
                    quote! { out[#offset..#offset_end].copy_from_slice(&self.#field_name); }
                )
            },
            FieldType::Bytes(size) => {
                let offset_end = offset + size;
                let size_tokens = quote! { #size };
                (
                    quote! { ::std::vec::Vec<u8> },
                    size,
                    quote! { bytes[#offset..#offset_end].to_vec() },
                    quote! {
                        let b_slice = self.#field_name.as_slice();
                        let cp_len = ::std::cmp::min(b_slice.len(), #size_tokens);
                        out[#offset..#offset+cp_len].copy_from_slice(&b_slice[..cp_len]);
                    }
                )
            },
            FieldType::Utf16 => {
                // Variable-length run; treated as a fixed-size 64-byte block.
                // `read_utf16le_z` stops at the first NUL, so the on-disk tail
                // is preserved on decode; encoding is length-prefix-aware and is
                // intentionally not auto-generated (see Utf16 note).
                let offset_end = offset + 64;
                (
                    quote! { ::std::string::String },
                    64,
                    quote! {
                        crate::payload::utf16::read_utf16le_z(
                            &bytes,
                            #offset,
                            #offset_end - #offset,
                        ).unwrap_or_default()
                    },
                    quote! { /* UTF-16 encode is not auto-generated */ }
                )
            },
            FieldType::Indirection => {
                let offset_end = offset + 16;
                (
                    quote! { crate::payload::indirection_proxy::IndirectionProxy },
                    16,
                    quote! { crate::payload::indirection_proxy::IndirectionProxy::decode(
                        bytes[#offset..#offset_end].try_into().unwrap_or([0; 16])) },
                    quote! { out[#offset..#offset_end].copy_from_slice(&self.#field_name.encode()); }
                )
            },
            FieldType::Bitfield => {
                let offset_end = offset + 4;
                (
                    quote! { u32 },
                    4,
                    quote! { u32::from_le_bytes(bytes[#offset..#offset_end].try_into().unwrap_or([0; 4])) },
                    quote! { out[#offset..#offset_end].copy_from_slice(&self.#field_name.to_le_bytes()); }
                )
            },
        };

        let doc = match &field.description {
            Some(d) => quote! { #[doc = #d] },
            None => quote! {},
        };

        fields_def.push(quote! {
            #doc
            pub #field_name: #rust_type
        });

        decode_stmts.push(quote! {
            let #field_name = #decode_expr;
        });

        encode_stmts.push(encode_expr);

        offset += size;
    }

    let struct_doc = match &schema.description {
        Some(d) => quote! { #[doc = #d] },
        None => quote! {},
    };

    let total_size = offset;
    let encode_size = offset;
    let chunk_name = &schema.name;


    quote! {
        #struct_doc
        #[derive(Debug, Clone, PartialEq, ::serde::Serialize, ::serde::Deserialize)]
        pub struct #struct_name {
            #( #fields_def, )*
            /// Entire original payload.
            pub raw: cdr_core::UnknownBytes,
        }

        pub fn decode(bytes: &[u8]) -> cdr_core::Result<#struct_name> {
            if bytes.len() < #total_size {
                return Err(cdr_core::Error::binary(
                    0,
                    format!("{} payload must be at least {} bytes, got {}", #chunk_name, #total_size, bytes.len()),
                ));
            }

            #( #decode_stmts )*

            Ok(#struct_name {
                #( #field_names, )*
                raw: cdr_core::UnknownBytes::at(0, bytes.to_vec()),
            })
        }

        #[allow(dead_code)]
        impl #struct_name {
            #[doc = "Encodes the payload into bytes."]
            pub fn encode(&self) -> [u8; #encode_size] {

                let mut out = [0u8; #encode_size];
                #( #encode_stmts )*
                out
            }
        }
    }
}

fn title_case(s: &str) -> String {
    s.split('_').map(|part| {
        let mut c = part.chars();
        match c.next() {
            None => String::new(),
            Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
        }
    }).collect()
}
