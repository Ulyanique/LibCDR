use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    let out_dir = env::var_os("OUT_DIR").unwrap();

    // We will parse the knowledge/schema/bbox.yaml using cdr_codegen
    // and write the generated code to bbox_generated.rs in OUT_DIR.

    println!("cargo:rerun-if-changed=../../../knowledge/schema/bbox.yaml");

    println!("cargo:rerun-if-changed=../../../knowledge/schema/trfd.yaml");

    println!("cargo:rerun-if-changed=../../../knowledge/schema/outl_header.yaml");

    println!("cargo:rerun-if-changed=../../../knowledge/schema/fild_header.yaml");

    println!("cargo:rerun-if-changed=../../../knowledge/schema/font_header.yaml");

    let yaml_path = PathBuf::from("../../../knowledge/schema/font_header.yaml");
    if yaml_path.exists() {
        let yaml_content = fs::read_to_string(yaml_path).unwrap();
        let schema: cdr_codegen::ChunkSchema = serde_yaml::from_str(&yaml_content).unwrap();

        let tokens = cdr_codegen::generate_decoder(&schema);

        let dest_path = PathBuf::from(&out_dir).join("font_header_generated.rs");
        fs::write(&dest_path, tokens.to_string()).unwrap();
    }


    let yaml_path = PathBuf::from("../../../knowledge/schema/fild_header.yaml");
    if yaml_path.exists() {
        let yaml_content = fs::read_to_string(yaml_path).unwrap();
        let schema: cdr_codegen::ChunkSchema = serde_yaml::from_str(&yaml_content).unwrap();

        let tokens = cdr_codegen::generate_decoder(&schema);

        let dest_path = PathBuf::from(&out_dir).join("fild_header_generated.rs");
        fs::write(&dest_path, tokens.to_string()).unwrap();
    }


    let yaml_path = PathBuf::from("../../../knowledge/schema/outl_header.yaml");
    if yaml_path.exists() {
        let yaml_content = fs::read_to_string(yaml_path).unwrap();
        let schema: cdr_codegen::ChunkSchema = serde_yaml::from_str(&yaml_content).unwrap();

        let tokens = cdr_codegen::generate_decoder(&schema);

        let dest_path = PathBuf::from(&out_dir).join("outl_header_generated.rs");
        fs::write(&dest_path, tokens.to_string()).unwrap();
    }


    let yaml_path = PathBuf::from("../../../knowledge/schema/trfd.yaml");
    if yaml_path.exists() {
        let yaml_content = fs::read_to_string(yaml_path).unwrap();
        let schema: cdr_codegen::ChunkSchema = serde_yaml::from_str(&yaml_content).unwrap();

        let tokens = cdr_codegen::generate_decoder(&schema);

        let dest_path = PathBuf::from(&out_dir).join("trfd_generated.rs");
        fs::write(&dest_path, tokens.to_string()).unwrap();
    }

    let yaml_path = PathBuf::from("../../../knowledge/schema/bbox.yaml");
    if yaml_path.exists() {
        let yaml_content = fs::read_to_string(yaml_path).unwrap();
        let schema: cdr_codegen::ChunkSchema = serde_yaml::from_str(&yaml_content).unwrap();

        let tokens = cdr_codegen::generate_decoder(&schema);

        let dest_path = PathBuf::from(&out_dir).join("bbox_generated.rs");
        fs::write(&dest_path, tokens.to_string()).unwrap();
    }



}
