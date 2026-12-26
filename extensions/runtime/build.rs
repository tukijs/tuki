fn main() -> Result<(), Box<dyn std::error::Error>> {
    tuki_transpiler::build::compile_directory("js")
}
