//! Build-time code generator for CDR binary chunks from declarative YAML schemas.

use proc_macro2::TokenStream;
use quote::quote;
use serde::{Deserialize, Serialize};

/// Represents a declarative chunk schema from YAML.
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
    /// An array of bytes of given length
    Bytes(usize),
}

/// Generates Rust code for decoding a chunk.
pub fn generate_decoder(schema: &ChunkSchema) -> TokenStream {
    let _name = &schema.name;
    // Basic scaffold for code generation
    quote! {
        // Implementation will go here
    }
}
